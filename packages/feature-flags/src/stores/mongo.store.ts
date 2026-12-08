import { getConnectionToken, type OrmConnection } from '@nl-framework/orm';
import { DEFAULT_COLLECTION } from '../constants';
import type {
  FeatureFlagPatch,
  FeatureFlagRecord,
  FeatureFlagStore,
  FeatureFlagStoreProvider,
} from '../interfaces';
import { normalizePatch } from './patch';

/** The slice of a MongoDB `Collection` this store uses. */
export interface FeatureFlagCollection {
  find(filter: Record<string, unknown>): { toArray(): Promise<Record<string, unknown>[]> };
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ upsertedCount?: number; upsertedId?: unknown }>;
  findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  createIndex(spec: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

/** The slice of a MongoDB `Db` this store uses. */
export interface FeatureFlagDatabase {
  collection(name: string): FeatureFlagCollection;
}

export interface MongoFeatureFlagStoreOptions {
  /** An `@nl-framework/orm` connection (MongoDB driver). */
  connection?: OrmConnection;
  /** Or a MongoDB `Db` directly. */
  db?: FeatureFlagDatabase;
  /** Collection name. Default `feature_flags`. */
  collection?: string;
  /** Create the unique `{ key: 1 }` index on first use. Default `true`. */
  ensureIndex?: boolean;
}

const isDatabase = (value: unknown): value is FeatureFlagDatabase =>
  Boolean(value && typeof (value as FeatureFlagDatabase).collection === 'function');

const isDuplicateKey = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 11000;

const toRecord = (doc: Record<string, unknown> | null | undefined): FeatureFlagRecord | null => {
  if (!doc) return null;
  const { _id: _ignored, ...rest } = doc;
  return rest as unknown as FeatureFlagRecord;
};

/**
 * MongoDB-backed store, one document per flag keyed by a unique `key`.
 *
 * Seeding uses an upsert with `$setOnInsert`, so an existing document is never
 * touched and replicas racing to seed the same key cannot both insert.
 */
export class MongoFeatureFlagStore implements FeatureFlagStore {
  private collectionPromise?: Promise<FeatureFlagCollection>;

  constructor(private readonly options: MongoFeatureFlagStoreOptions) {
    if (!options.connection && !options.db) {
      throw new Error('MongoFeatureFlagStore requires either a "connection" or a "db".');
    }
  }

  private collection(): Promise<FeatureFlagCollection> {
    this.collectionPromise ??= this.openCollection().catch((error) => {
      // Let the next call retry instead of caching a failed connection forever.
      this.collectionPromise = undefined;
      throw error;
    });
    return this.collectionPromise;
  }

  private async openCollection(): Promise<FeatureFlagCollection> {
    let db: unknown = this.options.db;
    if (!db && this.options.connection) {
      await this.options.connection.ensureConnection();
      db = this.options.connection.getDatabase();
    }
    if (!isDatabase(db)) {
      throw new Error('MongoFeatureFlagStore: the resolved database is not a MongoDB instance.');
    }
    const collection = db.collection(this.options.collection ?? DEFAULT_COLLECTION);
    if (this.options.ensureIndex !== false) {
      await collection.createIndex({ key: 1 }, { unique: true, name: 'feature_flags_key_unique' });
    }
    return collection;
  }

  async list(): Promise<FeatureFlagRecord[]> {
    const docs = await (await this.collection()).find({}).toArray();
    return docs.map((doc) => toRecord(doc)!);
  }

  async get(key: string): Promise<FeatureFlagRecord | null> {
    return toRecord(await (await this.collection()).findOne({ key }));
  }

  async insertIfMissing(record: FeatureFlagRecord): Promise<boolean> {
    try {
      const result = await (await this.collection()).updateOne(
        { key: record.key },
        { $setOnInsert: record },
        { upsert: true },
      );
      return (result.upsertedCount ?? (result.upsertedId ? 1 : 0)) > 0;
    } catch (error) {
      // Another replica inserted the same key between our match and insert.
      if (isDuplicateKey(error)) return false;
      throw error;
    }
  }

  async update(
    key: string,
    patch: FeatureFlagPatch & { updatedAt: Date },
  ): Promise<FeatureFlagRecord | null> {
    const result = await (await this.collection()).findOneAndUpdate(
      { key },
      { $set: normalizePatch(patch) },
      { returnDocument: 'after' },
    );
    // Driver v6+ returns the document; older drivers wrap it in `{ value }`.
    const doc =
      result && typeof result === 'object' && 'value' in result && !('key' in result)
        ? (result as { value: Record<string, unknown> | null }).value
        : (result as Record<string, unknown> | null);
    return toRecord(doc);
  }
}

export interface MongoFeatureFlagStoreProviderOptions {
  /** ORM connection name. Defaults to the default connection. */
  connectionName?: string;
  collection?: string;
  ensureIndex?: boolean;
}

/**
 * A store provider for `FeatureFlagsModule.forRoot({ store })` that builds a
 * {@link MongoFeatureFlagStore} on the app's `OrmModule` connection.
 *
 * ```ts
 * FeatureFlagsModule.forRoot({ catalog, store: mongoFeatureFlagStore() })
 * ```
 */
export const mongoFeatureFlagStore = (
  options: MongoFeatureFlagStoreProviderOptions = {},
): FeatureFlagStoreProvider => ({
  inject: [getConnectionToken(options.connectionName)],
  useFactory: (connection: OrmConnection) =>
    new MongoFeatureFlagStore({
      connection,
      collection: options.collection,
      ensureIndex: options.ensureIndex,
    }),
});
