import type { FeatureFlagContext, FeatureFlagRecord } from './interfaces';

/**
 * Stable 0-99 bucket for a user within one flag (32-bit FNV-1a of
 * `<key>:<userId>`). Keyed by flag too, so the same 10% of users do not get
 * every experiment at once.
 */
export const rolloutBucket = (key: string, userId: string): number => {
  let hash = 0x811c9dc5;
  const input = `${key}:${userId}`;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
};

/**
 * Whether `flag` is on for `context`. See `FeatureFlagTargeting` for the
 * precedence order. Denies beat allows so one account can be carved out of a
 * live feature; targeting sits below the global switch so turning a feature on
 * for everyone does not require clearing the rollout lists first.
 */
export const evaluateFeatureFlag = (
  flag: FeatureFlagRecord,
  context: FeatureFlagContext = {},
): boolean => {
  const userId = context.userId ? String(context.userId) : '';

  if (userId) {
    if (flag.disabledForUsers?.includes(userId)) return false;
    if (flag.enabledForUsers?.includes(userId)) return true;
  }

  if (flag.enabled === true) return true;

  if (flag.enabledForRoles?.length && context.roles?.length) {
    const held = new Set(context.roles);
    if (flag.enabledForRoles.some((role) => held.has(role))) return true;
  }

  const percentage = flag.rolloutPercentage ?? 0;
  if (userId && percentage > 0) {
    return rolloutBucket(flag.key, userId) < Math.min(percentage, 100);
  }

  return false;
};
