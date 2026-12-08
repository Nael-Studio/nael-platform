import { describe, expect, it } from 'bun:test';
import { AuditOutcome, InMemoryAuditStore, type AuditEvent } from '../src';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

const event = (overrides: Partial<AuditEvent> & { id: string; occurredAt: Date }): AuditEvent => ({
  action: 'thing.do',
  outcome: AuditOutcome.SUCCESS,
  actor: { kind: 'user', id: 'u1' },
  source: 'manual',
  ...overrides,
});

const seed = async () => {
  const store = new InMemoryAuditStore({ now: () => at(100) });
  await store.save(event({ id: 'a', occurredAt: at(1), action: 'member.add', actor: { kind: 'user', id: 'u1' }, scope: { id: 'p1' }, target: { type: 'Member', id: 'm1' } }));
  await store.save(event({ id: 'b', occurredAt: at(2), action: 'member.remove', actor: { kind: 'user', id: 'u2' }, scope: { id: 'p1' }, outcome: AuditOutcome.DENIED }));
  await store.save(event({ id: 'c', occurredAt: at(3), action: 'role.update', actor: { kind: 'user', id: 'u1' }, outcome: AuditOutcome.FAILURE, category: 'SETTINGS' }));
  await store.save(event({ id: 'd', occurredAt: at(3), action: 'member.add', actor: { kind: 'user', id: 'u3' }, scope: { id: 'p2', type: 'project' }, correlationId: 'r1' }));
  await store.save(event({ id: 'e', occurredAt: at(4), action: 'old.thing', expiresAt: at(50) }));
  return store;
};

describe('InMemoryAuditStore', () => {
  it('returns newest first, ties broken by id, and hides expired events', async () => {
    const store = await seed();
    const page = await store.query({});
    expect(page.items.map((item) => item.id)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('filters by actor, action, prefix, target, scope, outcome, category, correlation and time', async () => {
    const store = await seed();
    const ids = async (query: Parameters<InMemoryAuditStore['query']>[0]) =>
      (await store.query(query)).items.map((item) => item.id);

    expect(await ids({ actorId: 'u1' })).toEqual(['c', 'a']);
    expect(await ids({ action: 'member.add' })).toEqual(['d', 'a']);
    expect(await ids({ action: ['member.add', 'role.update'] })).toEqual(['d', 'c', 'a']);
    expect(await ids({ actionPrefix: 'member.' })).toEqual(['d', 'b', 'a']);
    expect(await ids({ targetType: 'Member', targetId: 'm1' })).toEqual(['a']);
    expect(await ids({ scopeId: 'p1' })).toEqual(['b', 'a']);
    expect(await ids({ scopeType: 'project' })).toEqual(['d']);
    expect(await ids({ outcome: AuditOutcome.DENIED })).toEqual(['b']);
    expect(await ids({ outcome: [AuditOutcome.DENIED, AuditOutcome.FAILURE] })).toEqual(['c', 'b']);
    expect(await ids({ category: 'SETTINGS' })).toEqual(['c']);
    expect(await ids({ correlationId: 'r1' })).toEqual(['d']);
    expect(await ids({ from: at(2), to: at(3) })).toEqual(['d', 'c', 'b']);
  });

  it('paginates with keyset cursors', async () => {
    const store = await seed();
    const first = await store.query({ limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(['d', 'c']);
    expect(first.nextCursor).toBeString();

    const second = await store.query({ limit: 2, cursor: first.nextCursor });
    expect(second.items.map((item) => item.id)).toEqual(['b', 'a']);
    expect(second.nextCursor).toBeUndefined();
  });

  it('paginates by page with totals', async () => {
    const store = await seed();
    const page = await store.query({ limit: 3, page: 2 });
    expect(page.items.map((item) => item.id)).toEqual(['a']);
    expect(page).toMatchObject({ page: 2, total: 4, totalPages: 2, limit: 3 });
  });

  it('treats a malformed cursor as the first page and clamps the limit', async () => {
    const store = await seed();
    const page = await store.query({ cursor: 'not-a-cursor', limit: 0 });
    expect(page.limit).toBe(1);
    expect(page.items.map((item) => item.id)).toEqual(['d']);
  });

  it('returns copies, so callers cannot rewrite history', async () => {
    const store = await seed();
    const found = await store.findById('a');
    found!.action = 'tampered';
    expect((await store.findById('a'))!.action).toBe('member.add');
  });
});
