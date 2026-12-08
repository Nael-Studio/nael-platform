import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { DocumentMetadata } from '../interfaces/document';

/**
 * How declared indexes are synchronised with the database.
 *
 * Defaults (also what `autoIndex: true` means) keep the historical behaviour:
 * fail loud on the first index that cannot be created, never drop anything.
 */
export interface IndexSyncOptions {
  /**
   * Throw on the first index that cannot be created (default `true`). Set to
   * `false` to try every index, log each failure loudly and carry on — e.g. so a
   * unique index over pre-existing duplicate data does not crash startup.
   */
  failOnError?: boolean;
  /**
   * When a **named** declared index (`options.name`) already exists with different
   * keys or options (Mongo error 85 `IndexOptionsConflict` / 86
   * `IndexKeySpecsConflict`), drop it and rebuild it from the declaration
   * (default `false`). Only indexes whose name is declared in code are ever
   * dropped. The drop + rebuild is not atomic: queries run unindexed meanwhile.
   */
  redefineOnConflict?: boolean;
}

/** `autoIndex` connection option: `true` = `{}` (fail-loud defaults), `false`/omitted = off. */
export type AutoIndexOption = boolean | IndexSyncOptions;

export interface IndexSyncFailure {
  collection: string;
  keys: IndexSpecification;
  name?: string;
  error: Error;
}

export interface IndexSyncReport {
  /** Indexes that exist as declared after the sync (created, already present, or redefined). */
  ensured: number;
  /** Named indexes that were dropped and rebuilt because their live definition drifted. */
  redefined: number;
  /** Indexes that could not be created (only populated when `failOnError: false`). */
  failed: IndexSyncFailure[];
}

/** Minimal collection surface used by the sync — keeps it testable with fakes. */
export interface IndexSyncCollection {
  createIndex(keys: IndexSpecification, options?: CreateIndexesOptions): Promise<string>;
  dropIndex(name: string): Promise<unknown>;
  /** Used before a redefine to confirm the named index exists and to restore it if the rebuild fails. */
  listIndexes?(): { toArray(): Promise<Array<Record<string, unknown>>> };
}

const LIVE_INDEX_INTERNAL_FIELDS = new Set(['v', 'key', 'ns']);

export interface IndexSyncDatabase {
  collection(name: string): IndexSyncCollection;
}

export interface IndexSyncLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, error?: unknown, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

/** Mongo error codes raised when a `createIndex` collides with a differently-shaped existing index. */
export const INDEX_CONFLICT_CODES: ReadonlySet<number> = new Set([85, 86]);

export const isIndexConflictError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'number' && INDEX_CONFLICT_CODES.has(code);
};

/** Resolve an `autoIndex` value to sync options, or `null` when auto-indexing is off. */
export const resolveAutoIndexOptions = (
  autoIndex: AutoIndexOption | undefined,
): Required<IndexSyncOptions> | null => {
  if (!autoIndex) {
    return null;
  }
  return resolveIndexSyncOptions(autoIndex === true ? {} : autoIndex);
};

export const resolveIndexSyncOptions = (options: IndexSyncOptions = {}): Required<IndexSyncOptions> => ({
  failOnError: options.failOnError ?? true,
  redefineOnConflict: options.redefineOnConflict ?? false,
});

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

/**
 * Create every index declared on `documents` (via `@Index`, `@Document({ indexes })`
 * or `@Prop({ index | unique })`). See {@link IndexSyncOptions} for the failure and
 * conflict policy. Returns a report and logs a one-line summary.
 */
export const syncDeclaredIndexes = async (
  db: IndexSyncDatabase,
  documents: DocumentMetadata[],
  logger: IndexSyncLogger,
  options: IndexSyncOptions = {},
): Promise<IndexSyncReport> => {
  const { failOnError, redefineOnConflict } = resolveIndexSyncOptions(options);
  const report: IndexSyncReport = { ensured: 0, redefined: 0, failed: [] };
  const withIndexes = documents.filter((metadata) => metadata.indexes.length > 0);

  for (const metadata of withIndexes) {
    const collection = db.collection(metadata.collection);
    for (const index of metadata.indexes) {
      const indexOptions = index.options ?? {};
      const name = indexOptions.name;
      try {
        try {
          const created = await collection.createIndex(index.keys, indexOptions);
          logger.debug(`Ensured index ${created} on ${metadata.collection}`);
        } catch (error) {
          if (!(redefineOnConflict && name && isIndexConflictError(error))) {
            throw error;
          }
          logger.warn(
            `Redefining index "${name}" on "${metadata.collection}": live index no longer matches ${JSON.stringify(
              index.keys,
            )}; dropping and rebuilding`,
            { collection: metadata.collection, index: name },
          );
          // Code 85 is also raised for "same keys under another name": then there
          // is nothing of ours to drop, so report the original error instead.
          const live = collection.listIndexes
            ? (await collection.listIndexes().toArray()).find((entry) => entry.name === name)
            : undefined;
          if (collection.listIndexes && !live) {
            throw error;
          }
          await collection.dropIndex(name);
          try {
            await collection.createIndex(index.keys, indexOptions);
          } catch (rebuildError) {
            // Don't leave the collection without the index it had: put the old
            // definition back, then report the failed rebuild.
            if (live) {
              const restoreOptions = Object.fromEntries(
                Object.entries(live).filter(([field]) => !LIVE_INDEX_INTERNAL_FIELDS.has(field)),
              ) as CreateIndexesOptions;
              await collection
                .createIndex(live.key as IndexSpecification, restoreOptions)
                .then(
                  () => logger.warn(`Restored the previous "${name}" index on "${metadata.collection}"`),
                  (restoreError: unknown) =>
                    logger.error(
                      `Could not restore the previous "${name}" index on "${metadata.collection}"`,
                      restoreError,
                    ),
                );
            }
            throw rebuildError;
          }
          report.redefined += 1;
        }
        report.ensured += 1;
      } catch (rawError) {
        const error = toError(rawError);
        const message = `Failed to create index ${name ? `"${name}" ` : ''}${JSON.stringify(
          index.keys,
        )} on collection "${metadata.collection}": ${error.message}`;
        if (failOnError) {
          throw new Error(message, { cause: rawError });
        }
        report.failed.push({ collection: metadata.collection, keys: index.keys, name, error });
        logger.error(message, error, { collection: metadata.collection, index: name });
      }
    }
  }

  if (withIndexes.length > 0) {
    const summary =
      `Ensured ${report.ensured} declared index(es) across ${withIndexes.length} collection(s)` +
      (report.redefined ? `, ${report.redefined} redefined` : '') +
      (report.failed.length ? `, ${report.failed.length} FAILED (see errors above)` : '');
    const meta = {
      ensured: report.ensured,
      redefined: report.redefined,
      failed: report.failed.length,
    };
    if (report.failed.length) {
      logger.warn(summary, meta);
    } else {
      logger.info(summary, meta);
    }
  }

  return report;
};
