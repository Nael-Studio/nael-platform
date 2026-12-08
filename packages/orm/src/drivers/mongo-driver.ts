import type { MongoClientOptions } from 'mongodb';
import type { CacheStore } from '@nl-framework/core';
import type { OrmConnection, OrmDriver, SeedHistoryFactoryOptions } from '../interfaces/driver';
import type { DocumentClass } from '../interfaces/document';
import { getDocumentMetadata } from '../decorators/document';
import { MongoConnection, type MongoConnectionOptions } from '../connection/mongo-connection';
import type { AutoIndexOption } from '../connection/index-sync';
import { MongoRepository } from '../repository/mongo-repository';
import { MongoSeedHistoryStore, type MongoSeedHistoryStoreOptions } from './mongo-seed-history-store';

export interface MongoDriverOptions {
  uri: string;
  dbName?: string;
  clientOptions?: MongoClientOptions;
  seedHistory?: MongoSeedHistoryStoreOptions;
  /**
   * Create all declared indexes after connecting. `true` = fail-loud; pass
   * `{ failOnError: false, redefineOnConflict: true }` for a non-fatal sync that also
   * rebuilds drifted named indexes. Off by default. See `IndexSyncOptions`.
   */
  autoIndex?: AutoIndexOption;
  /** Optional cache store backing per-call `find(..., { cache })` read-through. */
  cache?: CacheStore;
}

const createConnectionOptions = (
  options: MongoDriverOptions,
  connectionName: string,
): MongoConnectionOptions => ({
  ...options,
  connectionName,
});

export const createMongoDriver = (options: MongoDriverOptions): OrmDriver => ({
  name: 'mongo',
  createConnection: (connectionName, loggerFactory) =>
    new MongoConnection(createConnectionOptions(options, connectionName), loggerFactory),
  createRepository: async <T extends object>(
    connection: OrmConnection,
    entity: DocumentClass<T>,
  ) => {
    const mongoConnection = connection as MongoConnection;
    mongoConnection.registerEntity(entity);
    const metadata = getDocumentMetadata(entity);
    const collection = await mongoConnection.getCollection<T>(entity);
    // Entities registered after connect (forFeature) still get autoIndex applied.
    await mongoConnection.autoIndexEntity(entity);
    // Resolver used by populate() to reach related documents' collections on this connection.
    const resolveRelation = async (target: DocumentClass) => {
      mongoConnection.registerEntity(target);
      return {
        collection: await mongoConnection.getCollection(target),
        metadata: getDocumentMetadata(target),
      };
    };
    return new MongoRepository<T>(collection, metadata, mongoConnection.getWriteNotifier(), {
      resolveRelation,
      cache: options.cache,
    });
  },
  createSeedHistory: async (
    connection: OrmConnection,
    _factoryOptions: SeedHistoryFactoryOptions,
  ) => {
    const mongoConnection = connection as MongoConnection;
    return new MongoSeedHistoryStore(mongoConnection, options.seedHistory);
  },
});
