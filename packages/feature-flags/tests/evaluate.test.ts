import { describe, expect, it } from 'bun:test';
import { evaluateFeatureFlag, rolloutBucket, type FeatureFlagRecord } from '../src';

const flag = (overrides: Partial<FeatureFlagRecord> = {}): FeatureFlagRecord => ({
  key: 'feature',
  enabled: false,
  ...overrides,
});

describe('evaluateFeatureFlag', () => {
  it('uses the global switch for anonymous callers', () => {
    expect(evaluateFeatureFlag(flag({ enabled: true }))).toBe(true);
    expect(evaluateFeatureFlag(flag({ enabled: false, rolloutPercentage: 100 }))).toBe(false);
    expect(evaluateFeatureFlag(flag({ enabled: false, enabledForRoles: ['admin'] }), { roles: ['admin'] })).toBe(true);
  });

  it('per-user deny beats everything, per-user allow beats the global switch', () => {
    const target = flag({ enabled: true, disabledForUsers: ['bob'], enabledForUsers: ['bob', 'alice'] });
    expect(evaluateFeatureFlag(target, { userId: 'bob' })).toBe(false);
    expect(evaluateFeatureFlag(flag({ enabledForUsers: ['alice'] }), { userId: 'alice' })).toBe(true);
    expect(evaluateFeatureFlag(flag({ enabledForUsers: ['alice'] }), { userId: 'carol' })).toBe(false);
  });

  it('targets roles while the global switch is off', () => {
    const target = flag({ enabledForRoles: ['admin'] });
    expect(evaluateFeatureFlag(target, { userId: 'u', roles: ['user', 'admin'] })).toBe(true);
    expect(evaluateFeatureFlag(target, { userId: 'u', roles: ['user'] })).toBe(false);
  });

  it('rolls out by a stable per-flag hash of the user id', () => {
    const users = Array.from({ length: 2000 }, (_, i) => `user-${i}`);
    const at = (pct: number) =>
      users.filter((userId) => evaluateFeatureFlag(flag({ rolloutPercentage: pct }), { userId }));

    expect(at(0)).toHaveLength(0);
    expect(at(100)).toHaveLength(users.length);

    const ten = at(10);
    const thirty = at(30);
    // Roughly the requested share...
    expect(ten.length).toBeGreaterThan(120);
    expect(ten.length).toBeLessThan(280);
    // ...and raising the percentage only ever adds users.
    expect(ten.every((user) => thirty.includes(user))).toBe(true);
    // Deterministic across calls.
    expect(at(10)).toEqual(ten);
  });

  it('buckets differ between flags', () => {
    const users = Array.from({ length: 200 }, (_, i) => `u${i}`);
    const a = users.map((u) => rolloutBucket('a', u));
    const b = users.map((u) => rolloutBucket('b', u));
    expect(a).not.toEqual(b);
    expect(a.every((bucket) => bucket >= 0 && bucket < 100)).toBe(true);
  });
});
