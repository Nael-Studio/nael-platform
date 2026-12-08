import { describe, expect, it } from 'bun:test';
import { getDatabaseToken, getDocumentMetadata } from '@nl-framework/orm';
import { AuditOutcome, decodeAuditCursor, encodeAuditCursor, type AuditEvent } from '../src';
import {
  AuditEventDocument,
  MongoAuditStore,
  applyAuditCursor,
  buildAuditMongoFilter,
  fromAuditDocument,
  mongoAuditStore,
  toAuditDocument,
  type AuditCollectionLike,
} from '../src/mongo';

/** Records driver calls; the repo has no live-Mongo test pattern, so query building is unit-tested. */
class FakeCollection implements AuditCollectionLike {
  inserted: Record<string, unknown>[] = [];
  finds: Array<{ filter: Record<string, unknown>; options: unknown }> = [];
  counts: Record<string, unknown>[] = [];
  indexes: Array<{ keys: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  rows: Record<string, unknown>[] = [];

  async insertOne(doc: Record<string, unknown>) {
    this.inserted.push(doc);
    return { acknowledged: true };
  }
  find(filter: Record<string, unknown>, options?: unknown) {
    this.finds.push({ filter, options });
    return { toArray: async () => this.rows };
  }
  async countDocuments(filter: Record<string, unknown>) {
    this.counts.push(filter);
    return 7;
  }
  async findOne(filter: Record<string, unknown>) {
    return this.rows.find((row) => row._id === filter._id) ?? null;
  }
  async createIndex(keys: Record<string, unknown>, options?: Record<string, unknown>) {
    this.indexes.push({ keys, options });
    return 'ok';
  }
}

const fakeDb = (collection: FakeCollection) => {
  const names: string[] = [];
  return {
    names,
    collection(name: string) {
      names.push(name);
      return collection;
    },
  };
};

const sample: AuditEvent = {
  id: '0190-a',
  action: 'member.add',
  outcome: AuditOutcome.SUCCESS,
  actor: { kind: 'user', id: 'u1' },
  source: 'graphql',
  occurredAt: new Date('2026-01-01T00:00:00Z'),
  expiresAt: new Date('2027-01-01T00:00:00Z'),
};

describe('AuditEventDocument', () => {
  it('declares the feed indexes and a TTL index on expiresAt', () => {
    const metadata = getDocumentMetadata(AuditEventDocument);
    expect(metadata.collection).toBe('audit_events');
    expect(metadata.timestamps).toBe(false);
    expect(metadata.softDelete).toBe(false);
    const ttl = metadata.indexes.find((index) => index.options?.name === 'audit_events_ttl');
    expect(ttl).toEqual({ keys: { expiresAt: 1 }, options: { name: 'audit_events_ttl', expireAfterSeconds: 0 } });
    const names = metadata.indexes.map((index) => index.options?.name);
    expect(names).toContain('audit_events_actor');
    expect(names).toContain('audit_events_target');
    expect(names).toContain('audit_events_scope');
  });
});

describe('buildAuditMongoFilter', () => {
  it('maps every query field onto the stored shape', () => {
    const from = new Date('2026-01-01');
    const to = new Date('2026-02-01');
    expect(
      buildAuditMongoFilter({
        actorId: 'u1',
        action: ['a.b', 'c.d'],
        targetType: 'Member',
        targetId: 'm1',
        scopeId: 'p1',
        scopeType: 'project',
        outcome: AuditOutcome.DENIED,
        category: 'SETTINGS',
        severity: 'SECURITY',
        source: 'http',
        correlationId: 'r1',
        from,
        to,
      }),
    ).toEqual({
      'actor.id': 'u1',
      action: { $in: ['a.b', 'c.d'] },
      'target.type': 'Member',
      'target.id': 'm1',
      'scope.id': 'p1',
      'scope.type': 'project',
      outcome: 'DENIED',
      category: 'SETTINGS',
      severity: 'SECURITY',
      source: 'http',
      correlationId: 'r1',
      occurredAt: { $gte: from, $lte: to },
    });
  });

  it('anchors and escapes the action prefix', () => {
    expect(buildAuditMongoFilter({ actionPrefix: 'member.(x)' })).toEqual({ action: { $regex: '^member\\.\\(x\\)' } });
    expect(buildAuditMongoFilter({ action: 'member.add', actionPrefix: 'member.' })).toEqual({
      action: 'member.add',
      $and: [{ action: { $regex: '^member\\.' } }],
    });
  });

  it('builds a keyset condition from a cursor', () => {
    const cursor = encodeAuditCursor({ occurredAt: sample.occurredAt, id: 'x' });
    expect(decodeAuditCursor(cursor)).toEqual({ occurredAt: sample.occurredAt, id: 'x' });
    expect(applyAuditCursor({ 'actor.id': 'u1' }, cursor)).toEqual({
      'actor.id': 'u1',
      $and: [{ $or: [{ occurredAt: { $lt: sample.occurredAt } }, { occurredAt: sample.occurredAt, _id: { $lt: 'x' } }] }],
    });
    expect(applyAuditCursor({}, 'garbage')).toEqual({});
  });
});

describe('MongoAuditStore', () => {
  it('stores the event id as _id and round-trips', () => {
    const doc = toAuditDocument(sample);
    expect(doc._id).toBe('0190-a');
    expect('id' in doc).toBe(false);
    expect(fromAuditDocument(doc)).toEqual(sample);
  });

  it('inserts into the configured collection and ensures indexes on init', async () => {
    const collection = new FakeCollection();
    const db = fakeDb(collection);
    const store = new MongoAuditStore(db, { collection: 'activity' });
    await store.init();
    await store.save(sample);
    expect(db.names.every((name) => name === 'activity')).toBe(true);
    expect(collection.inserted[0]!._id).toBe('0190-a');
    expect(collection.indexes.some((index) => index.options?.expireAfterSeconds === 0)).toBe(true);

    const skip = new FakeCollection();
    await new MongoAuditStore(fakeDb(skip), { ensureIndexes: false }).init();
    expect(skip.indexes).toHaveLength(0);
  });

  it('queries newest first with limit + 1 and returns a cursor when more exist', async () => {
    const collection = new FakeCollection();
    collection.rows = [
      toAuditDocument({ ...sample, id: '3' }),
      toAuditDocument({ ...sample, id: '2' }),
      toAuditDocument({ ...sample, id: '1' }),
    ];
    const store = new MongoAuditStore(fakeDb(collection));
    const page = await store.query({ actorId: 'u1', limit: 2 });
    expect(collection.finds[0]).toEqual({
      filter: { 'actor.id': 'u1' },
      options: { sort: { occurredAt: -1, _id: -1 }, limit: 3 },
    });
    expect(page.items.map((item) => item.id)).toEqual(['3', '2']);
    expect(decodeAuditCursor(page.nextCursor)).toEqual({ occurredAt: sample.occurredAt, id: '2' });
  });

  it('uses skip/limit and a count in page mode', async () => {
    const collection = new FakeCollection();
    const store = new MongoAuditStore(fakeDb(collection));
    const page = await store.query({ scopeId: 'p1', page: 3, limit: 2 });
    expect(collection.finds[0]!.options).toEqual({ sort: { occurredAt: -1, _id: -1 }, skip: 4, limit: 2 });
    expect(collection.counts[0]).toEqual({ 'scope.id': 'p1' });
    expect(page).toMatchObject({ page: 3, total: 7, totalPages: 4 });
  });

  it('mongoAuditStore() injects the ORM database token', async () => {
    const factory = mongoAuditStore({ connectionName: 'audit' });
    expect(factory.inject).toEqual([getDatabaseToken('audit')]);
    const store = await factory.useFactory(fakeDb(new FakeCollection()));
    expect(store).toBeInstanceOf(MongoAuditStore);
  });
});
