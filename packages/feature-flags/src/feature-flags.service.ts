import { Inject, Injectable, type OnModuleInit } from '@nl-framework/core';
import { Logger, LoggerFactory } from '@nl-framework/logger';
import { FEATURE_FLAGS_OPTIONS, FEATURE_FLAG_STORE } from './constants';
import { evaluateFeatureFlag } from './evaluate';
import type {
  FeatureFlagContext,
  FeatureFlagDefinition,
  FeatureFlagPatch,
  FeatureFlagRecord,
  FeatureFlagStore,
  NormalizedFeatureFlagsOptions,
} from './interfaces';
import { normalizeList } from './stores/patch';

/** Raised by `set`/`update` for a key with no stored flag. */
export class FeatureFlagNotFoundError extends Error {
  constructor(readonly key: string) {
    super(`Feature flag "${key}" not found`);
    this.name = 'FeatureFlagNotFoundError';
  }
}

const toContext = (context?: FeatureFlagContext | string | null): FeatureFlagContext =>
  typeof context === 'string' ? { userId: context } : (context ?? {});

/** The record a catalog entry is seeded as. */
export const recordFromDefinition = (
  definition: FeatureFlagDefinition,
  now = new Date(),
): FeatureFlagRecord => {
  const targeting = definition.targeting ?? {};
  return {
    key: definition.key,
    enabled: definition.defaultEnabled ?? true,
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    ...(definition.metadata ? { metadata: { ...definition.metadata } } : {}),
    enabledForUsers: normalizeList(targeting.enabledForUsers ?? []),
    disabledForUsers: normalizeList(targeting.disabledForUsers ?? []),
    enabledForRoles: normalizeList(targeting.enabledForRoles ?? []),
    ...(targeting.rolloutPercentage !== undefined
      ? { rolloutPercentage: Math.max(0, Math.min(100, targeting.rolloutPercentage)) }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
};

/**
 * Reads and changes feature flags.
 *
 * The whole flag set is cached in-process for `cacheTtlMs`: flags are read on
 * nearly every request and the set is a handful of tiny records. `set` and
 * `update` invalidate the local cache at once; other replicas pick the change
 * up when their TTL lapses.
 */
@Injectable()
export class FeatureFlagsService implements OnModuleInit {
  private cache: FeatureFlagRecord[] | null = null;
  private cacheExpiresAt = 0;
  private inflight: Promise<FeatureFlagRecord[]> | null = null;
  /** Bumped by `invalidate`, so a load that started before a write is not cached. */
  private generation = 0;
  private readonly warnedUnknown = new Set<string>();
  private readonly logger: Logger;

  constructor(
    @Inject(FEATURE_FLAGS_OPTIONS) private readonly options: NormalizedFeatureFlagsOptions,
    @Inject(FEATURE_FLAG_STORE) private readonly store: FeatureFlagStore,
    loggerFactory?: LoggerFactory,
  ) {
    this.logger = loggerFactory
      ? loggerFactory.create({ context: 'FeatureFlagsService' })
      : new Logger({ context: 'FeatureFlagsService' });
  }

  async onModuleInit(): Promise<void> {
    if (this.options.seed) {
      await this.seed();
    }
  }

  /**
   * Inserts every catalog flag that has no stored row. Existing rows are never
   * modified, so a deploy cannot re-enable a feature an admin switched off.
   * Resolves the keys it inserted.
   */
  async seed(): Promise<string[]> {
    const inserted: string[] = [];
    const now = new Date();
    for (const definition of this.options.catalog) {
      try {
        if (await this.store.insertIfMissing(recordFromDefinition(definition, now))) {
          inserted.push(definition.key);
        }
      } catch (error) {
        this.logger.error(`Failed to seed feature flag "${definition.key}"`, error as Error);
      }
    }
    if (inserted.length) {
      this.logger.info(`Seeded feature flags: ${inserted.join(', ')}`);
    }
    this.invalidate();
    return inserted;
  }

  /** Drops the local cache; the next read goes to the store. */
  invalidate(): void {
    this.generation += 1;
    this.cache = null;
    this.cacheExpiresAt = 0;
    this.inflight = null;
  }

  private async load(): Promise<FeatureFlagRecord[]> {
    if (this.cache && Date.now() < this.cacheExpiresAt) {
      return this.cache;
    }
    if (this.inflight) {
      return this.inflight;
    }
    const generation = this.generation;
    const pending = this.store.list().then(
      (flags) => {
        if (generation === this.generation) {
          this.inflight = null;
          if (this.options.cacheTtlMs > 0) {
            this.cache = flags;
            this.cacheExpiresAt = Date.now() + this.options.cacheTtlMs;
          }
        }
        return flags;
      },
      (error) => {
        if (generation === this.generation) this.inflight = null;
        throw error;
      },
    );
    this.inflight = pending;
    return pending;
  }

  /** Every flag, catalog order first, then any stored flag the catalog no longer lists. */
  async list(): Promise<FeatureFlagRecord[]> {
    const flags = await this.load();
    const order = new Map(this.options.catalog.map((definition, index) => [definition.key, index]));
    const rank = (key: string) => order.get(key) ?? Number.MAX_SAFE_INTEGER;
    return [...flags].sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  }

  async get(key: string): Promise<FeatureFlagRecord | null> {
    return (await this.load()).find((flag) => flag.key === key) ?? null;
  }

  /**
   * Whether `key` is on for the caller. Pass a user id or a
   * `{ userId, roles }` context; omit it for the global state only.
   *
   * A catalog key with no stored flag (seeding failed, or the row was deleted)
   * falls back to its catalog definition, so a `defaultEnabled: false` flag
   * never opens by accident. Only keys missing from the catalog too answer
   * `unknownFlagEnabled` (default `true`).
   */
  async isEnabled(key: string, context?: FeatureFlagContext | string | null): Promise<boolean> {
    const flag = await this.get(key);
    if (!flag) {
      const definition = this.options.catalog.find((entry) => entry.key === key);
      if (definition) {
        return evaluateFeatureFlag(recordFromDefinition(definition), toContext(context));
      }
      if (!this.warnedUnknown.has(key)) {
        this.warnedUnknown.add(key);
        this.logger.warn(
          `Unknown feature flag "${key}"; treating as ${this.options.unknownFlagEnabled ? 'enabled' : 'disabled'}`,
        );
      }
      return this.options.unknownFlagEnabled;
    }
    return evaluateFeatureFlag(flag, toContext(context));
  }

  /** The keys switched on for the caller, in catalog order. */
  async enabledKeys(context?: FeatureFlagContext | string | null): Promise<string[]> {
    const resolved = toContext(context);
    return (await this.list())
      .filter((flag) => evaluateFeatureFlag(flag, resolved))
      .map((flag) => flag.key);
  }

  /** Flips the global switch. Throws `FeatureFlagNotFoundError` for an unknown key. */
  async set(
    key: string,
    enabled: boolean,
    options: { updatedBy?: string } = {},
  ): Promise<FeatureFlagRecord> {
    return this.update(key, { enabled, updatedBy: options.updatedBy });
  }

  /**
   * Changes the global switch, targeting, description or metadata. Omitted
   * fields are left untouched; targeting lists are replaced, trimmed and
   * de-duplicated.
   */
  async update(key: string, patch: FeatureFlagPatch): Promise<FeatureFlagRecord> {
    try {
      const updated = await this.store.update(key, { ...patch, updatedAt: new Date() });
      if (!updated) {
        throw new FeatureFlagNotFoundError(key);
      }
      return updated;
    } finally {
      // The write is what an admin just watched happen; do not make them wait
      // out the TTL on the instance that served it.
      this.invalidate();
    }
  }
}
