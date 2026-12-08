import {
  MongoClient,
  type ClientSession,
  type ClientSessionOptions,
  type Collection,
  type Db,
  type MongoClientOptions,
  type TransactionOptions,
} from 'mongodb';
import { LoggerFactory, Logger } from '@nl-framework/logger';
import type { DocumentClass, DocumentMetadata, BaseDocument } from '../interfaces/document';
import { getDocumentMetadata } from '../decorators/document';
import { normalizeConnectionName } from '../constants';
import type { OrmConnection } from '../interfaces/driver';
import { WriteNotifier, type EntityWriteListener } from '../events/write-notifier';
import {
  resolveAutoIndexOptions,
  syncDeclaredIndexes,
  type AutoIndexOption,
  type IndexSyncDatabase,
  type IndexSyncOptions,
  type IndexSyncReport,
} from './index-sync';

export interface MongoConnectionOptions {
  uri: string;
  dbName?: string;
  clientOptions?: MongoClientOptions;
  connectionName: string;
  /**
   * Create all indexes declared via `@Index` / `@Document({ indexes })` /
   * `@Prop({ index | unique })` right after connecting, and for entities registered
   * later (e.g. via `forFeature`) when their repository is created.
   *
   * - `true`: fail loud — the first index that cannot be created throws.
   * - `{ failOnError?: boolean; redefineOnConflict?: boolean }`: see `IndexSyncOptions`
   *   (`failOnError` defaults to `true`, `redefineOnConflict` to `false`).
   * - `false` / omitted (default): no automatic index creation.
   */
  autoIndex?: AutoIndexOption;
}

export interface WithTransactionOptions {
  session?: ClientSessionOptions;
  transaction?: TransactionOptions;
}

const sanitizeUri = (uri: string): string => {
  try {
    const url = new URL(uri);
    url.password = url.password ? '***' : '';
    return url.toString();
  } catch {
    return uri;
  }
};

export class MongoConnection implements OrmConnection {
  private client?: MongoClient;
  private database?: Db;
  private readonly entities = new Set<DocumentClass>();
  private readonly indexedEntities = new Set<DocumentClass>();
  private readonly logger: Logger;
  private readonly writeNotifier: WriteNotifier;

  constructor(
    private readonly options: MongoConnectionOptions,
    loggerFactory: LoggerFactory,
  ) {
    const connectionName = normalizeConnectionName(options.connectionName);
    this.logger = loggerFactory.create({ context: `MongoConnection(${connectionName})` });
    this.writeNotifier = new WriteNotifier(connectionName, this.logger);
  }

  getWriteNotifier(): WriteNotifier {
    return this.writeNotifier;
  }

  /** Subscribe to write events from every repository on this connection. Returns an unsubscribe function. */
  onWrite(listener: EntityWriteListener): () => void {
    return this.writeNotifier.onWrite(listener);
  }

  registerEntity(entity: DocumentClass): void {
    this.entities.add(entity);
  }

  getRegisteredEntities(): DocumentMetadata[] {
    return Array.from(this.entities).map((entity) => getDocumentMetadata(entity));
  }

  async onModuleInit(): Promise<void> {
    await this.ensureConnection();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.logger.info('MongoDB connection closed');
      this.client = undefined;
      this.database = undefined;
    }
  }

  async ensureConnection(): Promise<void> {
    if (this.client && this.database) {
      return;
    }

    const client = new MongoClient(this.options.uri, this.options.clientOptions);
    await client.connect();

    const dbName = this.options.dbName ?? client.db().databaseName;
    const database = client.db(dbName);

    this.client = client;
    this.database = database;

    this.logger.info('MongoDB connection established', {
      uri: sanitizeUri(this.options.uri),
      db: dbName,
      entities: this.entities.size,
    });

    const autoIndex = resolveAutoIndexOptions(this.options.autoIndex);
    if (autoIndex) {
      await this.syncIndexes(Array.from(this.entities), autoIndex);
    }
  }

  /**
   * Create every index declared on registered entities (via `@Index`,
   * `@Document({ indexes })` or `@Prop({ index | unique })`).
   *
   * Defaults to fail-loud: the first index that cannot be created throws. Pass
   * `{ failOnError: false }` to attempt every index and collect failures in the
   * returned report instead, and `{ redefineOnConflict: true }` to drop and rebuild
   * named indexes whose live definition no longer matches the declaration.
   */
  async ensureIndexes(options: IndexSyncOptions = {}): Promise<IndexSyncReport> {
    await this.ensureConnection();
    return this.syncIndexes(Array.from(this.entities), options);
  }

  /**
   * Apply `autoIndex` to an entity registered after the connection was established
   * (e.g. a `forFeature` entity). No-op when `autoIndex` is off, the connection is
   * not open yet (the post-connect sync will cover it), or the entity was already synced.
   */
  async autoIndexEntity(entity: DocumentClass): Promise<IndexSyncReport | undefined> {
    const autoIndex = resolveAutoIndexOptions(this.options.autoIndex);
    if (!autoIndex || !this.database || this.indexedEntities.has(entity)) {
      return undefined;
    }
    this.entities.add(entity);
    return this.syncIndexes([entity], autoIndex);
  }

  private async syncIndexes(entities: DocumentClass[], options: IndexSyncOptions): Promise<IndexSyncReport> {
    entities.forEach((entity) => this.indexedEntities.add(entity));
    return syncDeclaredIndexes(
      this.getDatabase() as unknown as IndexSyncDatabase,
      entities.map((entity) => getDocumentMetadata(entity)),
      this.logger,
      options,
    );
  }

  async startSession(options?: ClientSessionOptions): Promise<ClientSession> {
    await this.ensureConnection();
    return this.getClient().startSession(options);
  }

  /**
   * Run `fn` inside a MongoDB transaction. The session must be passed to every
   * repository call inside the callback (all read/write methods accept a
   * `session` option). The session is always ended, and the callback's return
   * value is returned once the transaction commits.
   */
  async withTransaction<T>(
    fn: (session: ClientSession) => Promise<T>,
    options: WithTransactionOptions = {},
  ): Promise<T> {
    const session = await this.startSession(options.session);
    try {
      return await session.withTransaction(async () => fn(session), options.transaction);
    } finally {
      await session.endSession();
    }
  }

  getClient(): MongoClient {
    if (!this.client) {
      throw new Error('Mongo connection not yet initialized. Call ensureConnection() first.');
    }
    return this.client;
  }

  getDatabase(): Db {
    if (!this.database) {
      throw new Error('Mongo connection not yet initialized. Call ensureConnection() first.');
    }
    return this.database;
  }

  async getCollection<T extends object>(
    document: DocumentClass<T>,
  ): Promise<Collection<T & BaseDocument>> {
    await this.ensureConnection();
    const metadata = getDocumentMetadata(document);
    const db = this.getDatabase();
    return db.collection<T & BaseDocument>(metadata.collection);
  }
}
