import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { LoggerFactory } from '@nl-framework/logger';
import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import {
  resolveAutoIndexOptions,
  syncDeclaredIndexes,
  type IndexSyncLogger,
} from '../src/connection/index-sync';
import { MongoConnection } from '../src/connection/mongo-connection';
import { Document, Index } from '../src/decorators/document';
import type { DocumentMetadata } from '../src/interfaces/document';

type LiveIndex = { keys: IndexSpecification; options: CreateIndexesOptions };

const mongoError = (code: number, message: string) => Object.assign(new Error(message), { code });

/** Fake collection modelling just enough of Mongo's createIndex conflict semantics. */
const createFakeDb = (
  seed: Record<string, Record<string, LiveIndex>> = {},
  withListIndexes = false,
) => {
  const live: Record<string, Record<string, LiveIndex>> = structuredClone(seed);
  const calls: string[] = [];
  const failures = new Map<string, Error>(); // "collection:name" -> error to throw on create

  const nameFor = (keys: IndexSpecification, options: CreateIndexesOptions) =>
    options.name ??
    Object.entries(keys as Record<string, unknown>)
      .map(([field, dir]) => `${field}_${dir}`)
      .join('_');

  const db = {
    collection(collectionName: string) {
      live[collectionName] ??= {};
      const indexes = live[collectionName]!;
      return {
        async createIndex(keys: IndexSpecification, options: CreateIndexesOptions = {}) {
          const name = nameFor(keys, options);
          calls.push(`create ${collectionName}.${name}`);
          const forced = failures.get(`${collectionName}:${name}`);
          if (forced) throw forced;
          const existing = indexes[name];
          if (existing) {
            if (JSON.stringify(existing.keys) !== JSON.stringify(keys)) {
              throw mongoError(86, `Index key specs conflict for ${name}`);
            }
            if (Boolean(existing.options.unique) !== Boolean(options.unique)) {
              throw mongoError(85, `Index options conflict for ${name}`);
            }
            return name;
          }
          indexes[name] = { keys, options };
          return name;
        },
        async dropIndex(name: string) {
          calls.push(`drop ${collectionName}.${name}`);
          if (!indexes[name]) throw mongoError(27, 'index not found');
          delete indexes[name];
        },
        ...(withListIndexes
          ? {
              listIndexes: () => ({
                toArray: async () =>
                  Object.entries(indexes).map(([name, index]) => ({
                    v: 2,
                    name,
                    key: index.keys,
                    ...index.options,
                  })),
              }),
            }
          : {}),
      };
    },
  };
  return { db, live, calls, failures };
};

const createLogger = () => {
  const entries: { level: string; message: string }[] = [];
  const logger: IndexSyncLogger = {
    info: (message) => entries.push({ level: 'info', message }),
    warn: (message) => entries.push({ level: 'warn', message }),
    error: (message) => entries.push({ level: 'error', message }),
    debug: (message) => entries.push({ level: 'debug', message }),
  };
  return { logger, entries };
};

const meta = (collection: string, indexes: DocumentMetadata['indexes']): DocumentMetadata => ({
  target: class {},
  collection,
  timestamps: false,
  softDelete: false,
  indexes,
});

describe('resolveAutoIndexOptions', () => {
  it('treats false/undefined as off and true as fail-loud defaults', () => {
    expect(resolveAutoIndexOptions(undefined)).toBeNull();
    expect(resolveAutoIndexOptions(false)).toBeNull();
    expect(resolveAutoIndexOptions(true)).toEqual({ failOnError: true, redefineOnConflict: false });
    expect(resolveAutoIndexOptions({ failOnError: false })).toEqual({
      failOnError: false,
      redefineOnConflict: false,
    });
  });
});

describe('syncDeclaredIndexes', () => {
  const duplicateError = mongoError(11000, 'E11000 duplicate key error');

  it('creates every declared index and logs a summary', async () => {
    const { db, live } = createFakeDb();
    const { logger, entries } = createLogger();
    const report = await syncDeclaredIndexes(db, [
      meta('users', [{ keys: { email: 1 }, options: { unique: true } }, { keys: { tenantId: 1 } }]),
      meta('orders', [{ keys: { userId: 1, createdAt: -1 } }]),
      meta('empty', []),
    ], logger);

    expect(report).toEqual({ ensured: 3, redefined: 0, failed: [] });
    expect(Object.keys(live.users!)).toEqual(['email_1', 'tenantId_1']);
    expect(entries.find((e) => e.level === 'info')?.message).toBe(
      'Ensured 3 declared index(es) across 2 collection(s)',
    );
  });

  it('fails loud by default on the first error', async () => {
    const { db, failures, calls } = createFakeDb();
    failures.set('users:email_1', duplicateError);
    const { logger } = createLogger();

    await expect(
      syncDeclaredIndexes(db, [meta('users', [{ keys: { email: 1 }, options: { unique: true } }, { keys: { a: 1 } }])], logger),
    ).rejects.toThrow('Failed to create index {"email":1} on collection "users": E11000');
    expect(calls).toEqual(['create users.email_1']); // stopped at the first failure
  });

  it('with failOnError: false, attempts every index and reports failures', async () => {
    const { db, failures, live } = createFakeDb();
    failures.set('users:email_1', duplicateError);
    const { logger, entries } = createLogger();

    const report = await syncDeclaredIndexes(
      db,
      [meta('users', [{ keys: { email: 1 }, options: { unique: true } }, { keys: { tenantId: 1 } }])],
      logger,
      { failOnError: false },
    );

    expect(report.ensured).toBe(1);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]).toMatchObject({ collection: 'users', keys: { email: 1 } });
    expect(report.failed[0]!.error).toBe(duplicateError);
    expect(Object.keys(live.users!)).toEqual(['tenantId_1']);
    expect(entries.some((e) => e.level === 'error' && e.message.includes('E11000'))).toBe(true);
    expect(entries.at(-1)).toEqual({
      level: 'warn',
      message: 'Ensured 1 declared index(es) across 1 collection(s), 1 FAILED (see errors above)',
    });
  });

  it('does not redefine conflicting indexes unless asked', async () => {
    const { db, calls } = createFakeDb({ users: { by_email: { keys: { email: 1 }, options: {} } } });
    const { logger } = createLogger();

    await expect(
      syncDeclaredIndexes(db, [meta('users', [{ keys: { email: 1 }, options: { name: 'by_email', unique: true } }])], logger),
    ).rejects.toThrow('Index options conflict');
    expect(calls.some((call) => call.startsWith('drop'))).toBe(false);
  });

  it('with redefineOnConflict, drops and rebuilds a drifted named index (codes 85 and 86)', async () => {
    const { db, live, calls } = createFakeDb({
      users: {
        by_email: { keys: { email: 1 }, options: {} }, // options drift -> 85
        by_tenant: { keys: { tenantId: 1 }, options: {} }, // key drift -> 86
      },
    });
    const { logger, entries } = createLogger();

    const report = await syncDeclaredIndexes(
      db,
      [
        meta('users', [
          { keys: { email: 1 }, options: { name: 'by_email', unique: true } },
          { keys: { tenantId: 1, createdAt: -1 }, options: { name: 'by_tenant' } },
        ]),
      ],
      logger,
      { redefineOnConflict: true },
    );

    expect(report).toEqual({ ensured: 2, redefined: 2, failed: [] });
    expect(live.users!.by_email!.options.unique).toBe(true);
    expect(live.users!.by_tenant!.keys).toEqual({ tenantId: 1, createdAt: -1 });
    expect(calls).toEqual([
      'create users.by_email',
      'drop users.by_email',
      'create users.by_email',
      'create users.by_tenant',
      'drop users.by_tenant',
      'create users.by_tenant',
    ]);
    expect(entries.at(-1)?.message).toBe('Ensured 2 declared index(es) across 1 collection(s), 2 redefined');
  });

  it('never drops an index whose name is not declared', async () => {
    // Unnamed declaration colliding on the auto-generated name: not ours to drop.
    const { db, calls } = createFakeDb({ users: { email_1: { keys: { email: 1 }, options: {} } } });
    const { logger } = createLogger();

    const report = await syncDeclaredIndexes(
      db,
      [meta('users', [{ keys: { email: 1 }, options: { unique: true } }])],
      logger,
      { redefineOnConflict: true, failOnError: false },
    );

    expect(report.failed).toHaveLength(1);
    expect(calls.some((call) => call.startsWith('drop'))).toBe(false);
  });

  it('only redefines on conflict codes, not on other errors', async () => {
    const { db, failures, calls } = createFakeDb();
    failures.set('users:by_email', duplicateError);
    const { logger } = createLogger();

    const report = await syncDeclaredIndexes(
      db,
      [meta('users', [{ keys: { email: 1 }, options: { name: 'by_email', unique: true } }])],
      logger,
      { redefineOnConflict: true, failOnError: false },
    );
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]!.name).toBe('by_email');
    expect(calls).toEqual(['create users.by_email']);
  });
});

describe('MongoConnection index sync', () => {
  const loggerFactory = new LoggerFactory({ level: 'FATAL', transports: [{ log: () => {} }] });

  @Document({ collection: 'idx_users' })
  @Index({ email: 1 }, { unique: true, name: 'by_email' })
  class IdxUser {}

  @Document({ collection: 'idx_orders' })
  @Index({ userId: 1 })
  class IdxOrder {}

  /** A connection whose Mongo client is replaced by the fake db (no live server). */
  const connect = (autoIndex: unknown, fake: ReturnType<typeof createFakeDb>) => {
    const connection = new MongoConnection(
      { uri: 'mongodb://fake', connectionName: 'default', autoIndex: autoIndex as never },
      loggerFactory,
    );
    Object.assign(connection as unknown as Record<string, unknown>, { client: {}, database: fake.db });
    return connection;
  };

  it('ensureIndexes returns a report and honours non-fatal options', async () => {
    const fake = createFakeDb();
    fake.failures.set('idx_users:by_email', mongoError(11000, 'dup'));
    const connection = connect(undefined, fake);
    connection.registerEntity(IdxUser);
    connection.registerEntity(IdxOrder);

    await expect(connection.ensureIndexes()).rejects.toThrow('dup');
    const report = await connection.ensureIndexes({ failOnError: false });
    expect(report.ensured).toBe(1);
    expect(report.failed.map((f) => f.name)).toEqual(['by_email']);
  });

  it('autoIndexEntity syncs late-registered entities once, and only when autoIndex is on', async () => {
    const off = createFakeDb();
    expect(await connect(false, off).autoIndexEntity(IdxOrder)).toBeUndefined();
    expect(off.calls).toEqual([]);

    const on = createFakeDb();
    const connection = connect({ failOnError: false }, on);
    const report = await connection.autoIndexEntity(IdxOrder);
    expect(report).toEqual({ ensured: 1, redefined: 0, failed: [] });
    expect(await connection.autoIndexEntity(IdxOrder)).toBeUndefined();
    expect(on.calls).toEqual(['create idx_orders.userId_1']);
  });
});

describe('syncDeclaredIndexes redefine safety', () => {
  it('restores the previous index when the rebuild fails', async () => {
    const { db, live } = createFakeDb(
      { users: { email_unique: { keys: { email: 1 }, options: { name: 'email_unique' } } } },
      true,
    );
    const { logger } = createLogger();
    const declared = meta('users', [{ keys: { email: 1 }, options: { name: 'email_unique', unique: true } }]);
    // First create hits the conflict (85); the rebuild then fails like a unique
    // index over duplicate data would; the restore goes through.
    let attempts = 0;
    const report = await syncDeclaredIndexes(
      {
        collection: (name: string) => {
          const collection = db.collection(name);
          return {
            ...collection,
            createIndex: async (keys: IndexSpecification, options?: CreateIndexesOptions) => {
              attempts += 1;
              if (attempts === 1) throw mongoError(85, 'Index options conflict');
              if (attempts === 2) throw mongoError(11000, 'E11000 duplicate key error');
              return collection.createIndex(keys, options);
            },
          };
        },
      },
      [declared],
      logger,
      { failOnError: false, redefineOnConflict: true },
    );
    expect(report.failed).toHaveLength(1);
    expect(live.users!.email_unique).toBeDefined();
    expect(live.users!.email_unique!.options.unique).toBeUndefined();
  });

  it('does not drop anything when the declared name is not a live index', async () => {
    const { db, calls } = createFakeDb({ users: { email_1: { keys: { email: 1 }, options: {} } } }, true);
    const { logger } = createLogger();
    const report = await syncDeclaredIndexes(
      {
        collection: (name: string) => ({
          ...db.collection(name),
          createIndex: async () => {
            throw mongoError(85, 'Index already exists with a different name: email_1');
          },
        }),
      },
      [meta('users', [{ keys: { email: 1 }, options: { name: 'email_lookup' } }])],
      logger,
      { failOnError: false, redefineOnConflict: true },
    );
    expect(report.failed).toHaveLength(1);
    expect(calls.some((call) => call.startsWith('drop'))).toBe(false);
  });
});
