import { getDatabaseToken, getDocumentMetadata } from '@nl-framework/orm';
import { DEFAULT_COLLECTION } from '../constants';
import type { AuditEvent, AuditPage, AuditQuery, AuditStore, AuditStoreFactory } from '../interfaces';
import { decodeAuditCursor, encodeAuditCursor, normalizeLimit, normalizePage } from '../stores/query';
import { AuditEventDocument } from './audit-event.document';

type MongoFilter = Record<string, unknown>;

/** The slice of the MongoDB driver's `Collection` the store uses. */
export interface AuditCollectionLike {
  insertOne(doc: Record<string, unknown>): Promise<unknown>;
  find(
    filter: MongoFilter,
    options?: { sort?: Record<string, 1 | -1>; skip?: number; limit?: number },
  ): { toArray(): Promise<Record<string, unknown>[]> };
  countDocuments(filter: MongoFilter): Promise<number>;
  findOne(filter: MongoFilter): Promise<Record<string, unknown> | null>;
  createIndex(keys: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

/** The slice of the MongoDB driver's `Db` the store uses. */
export interface AuditDbLike {
  collection(name: string): unknown;
}

export interface MongoAuditStoreOptions {
  /** ORM connection to use. Default: the default connection. */
  connectionName?: string;
  /** Collection name. Default `audit_events`. */
  collection?: string;
  /** Create the declared indexes (including the TTL index) on `init()`. Default `true`. */
  ensureIndexes?: boolean;
}

export const AUDIT_SORT: Record<string, 1 | -1> = { occurredAt: -1, _id: -1 };

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const inOrEq = <T>(value: T | T[]): unknown => (Array.isArray(value) ? { $in: value } : value);

/**
 * Translate an `AuditQuery` into a MongoDB filter. Pure, so it is unit-tested
 * without a database. Cursor and pagination are applied by the store.
 */
export const buildAuditMongoFilter = (query: AuditQuery): MongoFilter => {
  const filter: MongoFilter = {};
  if (query.actorId !== undefined) filter['actor.id'] = query.actorId;
  if (query.action !== undefined) filter.action = inOrEq(query.action);
  if (query.actionPrefix) {
    // Anchored and escaped: a prefix of `a.b` must not become a wildcard. An
    // anchored regex still uses the `action` index.
    const prefix = { $regex: `^${escapeRegex(query.actionPrefix)}` };
    if (filter.action === undefined) {
      filter.action = prefix;
    } else {
      filter.$and = [{ action: prefix }];
    }
  }
  if (query.targetType !== undefined) filter['target.type'] = query.targetType;
  if (query.targetId !== undefined) filter['target.id'] = query.targetId;
  if (query.scopeId !== undefined) filter['scope.id'] = query.scopeId;
  if (query.scopeType !== undefined) filter['scope.type'] = query.scopeType;
  if (query.outcome !== undefined) filter.outcome = inOrEq(query.outcome);
  if (query.category !== undefined) filter.category = query.category;
  if (query.severity !== undefined) filter.severity = query.severity;
  if (query.source !== undefined) filter.source = query.source;
  if (query.correlationId !== undefined) filter.correlationId = query.correlationId;
  if (query.from || query.to) {
    const range: Record<string, Date> = {};
    if (query.from) range.$gte = query.from;
    if (query.to) range.$lte = query.to;
    filter.occurredAt = range;
  }
  return filter;
};

/** Adds the keyset condition for "items after this cursor" to a filter. */
export const applyAuditCursor = (filter: MongoFilter, cursor: string | undefined): MongoFilter => {
  const decoded = decodeAuditCursor(cursor);
  if (!decoded) {
    return filter;
  }
  const keyset = {
    $or: [
      { occurredAt: { $lt: decoded.occurredAt } },
      { occurredAt: decoded.occurredAt, _id: { $lt: decoded.id } },
    ],
  };
  const existing = Array.isArray(filter.$and) ? (filter.$and as MongoFilter[]) : [];
  return { ...filter, $and: [...existing, keyset] };
};

export const toAuditDocument = (event: AuditEvent): Record<string, unknown> => {
  const { id, ...rest } = event;
  return { _id: id, ...rest };
};

export const fromAuditDocument = (doc: Record<string, unknown>): AuditEvent => {
  const { _id, ...rest } = doc;
  return { ...(rest as Omit<AuditEvent, 'id'>), id: String(_id) };
};

/**
 * MongoDB store built on `@nl-framework/orm`. Writes go straight to the
 * collection (not through a repository) so the ORM write notifier never sees
 * the audit log's own writes — otherwise every listener would receive events
 * about events. Retention is a TTL index on `expiresAt`, not a timer.
 */
export class MongoAuditStore implements AuditStore {
  private readonly collectionName: string;

  constructor(
    private readonly db: AuditDbLike,
    private readonly options: MongoAuditStoreOptions = {},
  ) {
    this.collectionName = options.collection ?? getDocumentMetadata(AuditEventDocument).collection ?? DEFAULT_COLLECTION;
  }

  private get collection(): AuditCollectionLike {
    return this.db.collection(this.collectionName) as AuditCollectionLike;
  }

  async init(): Promise<void> {
    if (this.options.ensureIndexes === false) {
      return;
    }
    const collection = this.collection;
    for (const index of getDocumentMetadata(AuditEventDocument).indexes) {
      await collection.createIndex(
        index.keys as Record<string, unknown>,
        (index.options ?? {}) as Record<string, unknown>,
      );
    }
  }

  async save(event: AuditEvent): Promise<void> {
    await this.collection.insertOne(toAuditDocument(event));
  }

  async query(query: AuditQuery): Promise<AuditPage> {
    const limit = normalizeLimit(query.limit);
    const base = buildAuditMongoFilter(query);
    const page = normalizePage(query.page);

    if (page !== undefined) {
      const [rows, total] = await Promise.all([
        this.collection.find(base, { sort: AUDIT_SORT, skip: (page - 1) * limit, limit }).toArray(),
        this.collection.countDocuments(base),
      ]);
      return {
        items: rows.map(fromAuditDocument),
        limit,
        page,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      };
    }

    const filter = applyAuditCursor(base, query.cursor);
    // One extra row tells us whether another page exists without a count.
    const rows = await this.collection.find(filter, { sort: AUDIT_SORT, limit: limit + 1 }).toArray();
    const items = rows.slice(0, limit).map(fromAuditDocument);
    const last = items[items.length - 1];
    const nextCursor =
      rows.length > limit && last ? encodeAuditCursor({ occurredAt: new Date(last.occurredAt), id: last.id }) : undefined;
    return { items, limit, nextCursor };
  }

  async findById(id: string): Promise<AuditEvent | null> {
    const doc = await this.collection.findOne({ _id: id });
    return doc ? fromAuditDocument(doc) : null;
  }
}

/**
 * `AuditModule` store option for MongoDB through `@nl-framework/orm`:
 *
 * ```ts
 * AuditModule.forRoot({ store: mongoAuditStore(), retention: { days: 400 } })
 * ```
 */
export const mongoAuditStore = (options: MongoAuditStoreOptions = {}): AuditStoreFactory => ({
  useFactory: (db: AuditDbLike) => new MongoAuditStore(db, options),
  inject: [getDatabaseToken(options.connectionName)],
});
