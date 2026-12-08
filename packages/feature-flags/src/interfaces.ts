import type { ClassType, Token } from '@nl-framework/core';

/**
 * Who a flag is being evaluated for. Every field is optional: an empty context
 * (an anonymous caller, a background job) gets the flag's global state only.
 */
export interface FeatureFlagContext {
  /** Stable user id. Drives the user allow/deny lists and the percentage rollout. */
  userId?: string | null;
  /** Role slugs the caller holds. Drives `enabledForRoles`. */
  roles?: readonly string[];
}

/**
 * Optional targeting carried by a stored flag. Resolution order, highest
 * precedence first (see `evaluateFeatureFlag`):
 *
 *   1. `disabledForUsers` contains the user  -> off
 *   2. `enabledForUsers` contains the user   -> on
 *   3. the global `enabled` switch           -> on
 *   4. one of the caller's roles is targeted -> on
 *   5. the user falls inside `rolloutPercentage` -> on
 *   6. otherwise                             -> off
 */
export interface FeatureFlagTargeting {
  /** User ids the flag is on for, whatever the global switch says. */
  enabledForUsers?: string[];
  /** User ids the flag is off for, whatever else says. Highest precedence. */
  disabledForUsers?: string[];
  /** Role slugs the flag is on for while the global switch is off. */
  enabledForRoles?: string[];
  /**
   * 0-100. While the global switch is off, a user whose stable hash of
   * `<flag key>:<user id>` falls below this bucket gets the flag. The same user
   * always lands in the same bucket for a given flag, so raising the percentage
   * only ever adds users.
   */
  rolloutPercentage?: number;
}

/** One entry of the catalog passed to `FeatureFlagsModule.forRoot`. */
export interface FeatureFlagDefinition {
  /** Stable slug referenced by `@RequireFeature` and `isEnabled`. */
  key: string;
  description?: string;
  /**
   * State the flag is seeded with when it has no stored row yet. Defaults to
   * `true`, so adding an existing area to the catalog is a no-op until somebody
   * switches it off. Set `false` for work that should ship dark.
   */
  defaultEnabled?: boolean;
  /** Free-form data for the app (a label, a UI group, an owner...). Seeded once. */
  metadata?: Record<string, unknown>;
  /** Initial targeting, seeded once alongside `defaultEnabled`. */
  targeting?: FeatureFlagTargeting;
}

export type FeatureFlagCatalog = readonly FeatureFlagDefinition[];

/** A flag as held by a {@link FeatureFlagStore}. */
export interface FeatureFlagRecord extends FeatureFlagTargeting {
  key: string;
  enabled: boolean;
  description?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
  /** Whoever made the last change, when the caller of `set`/`update` says so. */
  updatedBy?: string;
}

/** Fields `FeatureFlagsService.update` may change. Omitted fields are left alone. */
export interface FeatureFlagPatch extends FeatureFlagTargeting {
  enabled?: boolean;
  description?: string;
  metadata?: Record<string, unknown>;
  updatedBy?: string;
}

/**
 * Persistence for flags. Implementations must make `insertIfMissing` a no-op
 * for a key that already exists: seeding relies on it never overwriting a
 * value an admin changed.
 */
export interface FeatureFlagStore {
  list(): Promise<FeatureFlagRecord[]>;
  get(key: string): Promise<FeatureFlagRecord | null>;
  /** Inserts the record unless its key exists. Resolves `true` when it inserted. */
  insertIfMissing(record: FeatureFlagRecord): Promise<boolean>;
  /** Applies the patch; resolves the updated record, or `null` for an unknown key. */
  update(key: string, patch: FeatureFlagPatch & { updatedAt: Date }): Promise<FeatureFlagRecord | null>;
}

/**
 * A store built through dependency injection (e.g. one needing an ORM
 * connection). See `mongoFeatureFlagStore()`.
 */
export interface FeatureFlagStoreProvider {
  useFactory: (...args: any[]) => FeatureFlagStore | Promise<FeatureFlagStore>;
  inject?: Token[];
}

/** What a gated handler does when its feature is off. */
export interface FeatureDenialOptions {
  /**
   * HTTP status returned for a disabled feature. Default `404`, so a switched-off
   * area is indistinguishable from one that does not exist.
   */
  httpStatus?: number;
  /** `extensions.code` of the GraphQL error. Default `'FEATURE_DISABLED'`. */
  graphqlCode?: string;
  /**
   * Include the feature key in the HTTP body and GraphQL error. Default `false`
   * for HTTP (do not reveal) and `true` for GraphQL, where clients need to know
   * which feature to hide.
   */
  exposeFeatureKey?: boolean | { http?: boolean; graphql?: boolean };
}

/**
 * Turns the signed-in user (from `getAuthUser`) and the raw execution context
 * into a {@link FeatureFlagContext}. The default reads `user.id` and roles from
 * `user.roles` (array) or `user.role` (comma-separated string, as Better Auth's
 * admin plugin stores it).
 */
export type FeatureContextResolver = (
  user: Record<string, unknown> | null,
  executionContext: unknown,
) => FeatureFlagContext | Promise<FeatureFlagContext>;

export interface FeatureFlagsModuleOptions {
  /** The flags this app knows about. Seeded into the store at startup. */
  catalog: FeatureFlagCatalog;
  /** Defaults to an `InMemoryFeatureFlagStore`. */
  store?: FeatureFlagStore | FeatureFlagStoreProvider;
  /**
   * How long the flag set is cached in-process. Default 15s: long enough to keep
   * flag checks off the database on every request, short enough that a toggle
   * made on one replica reaches the others quickly. `0` disables the cache.
   * `set`/`update` always invalidate the local cache immediately.
   */
  cacheTtlMs?: number;
  /**
   * Register `FeatureGuard` as a global HTTP and GraphQL guard, so every
   * `@RequireFeature` is enforced without `@UseGuards(FeatureGuard)`. Default
   * `false`. Register it after the auth guard so user targeting sees the user.
   */
  global?: boolean;
  /** Seed the catalog at startup. Default `true`. */
  seed?: boolean;
  /**
   * What `isEnabled` answers for a key that has no stored row. Default `true`
   * (fail open): a failed seed or a renamed flag must not take down every gated
   * endpoint. Set `false` to fail closed.
   */
  unknownFlagEnabled?: boolean;
  denial?: FeatureDenialOptions;
  contextResolver?: FeatureContextResolver;
}

/** Options a `forRootAsync` factory resolves to. The store must be an instance. */
export type FeatureFlagsResolvedOptions = Omit<FeatureFlagsModuleOptions, 'store' | 'global'> & {
  store?: FeatureFlagStore;
};

export interface FeatureFlagsOptionsFactory {
  createFeatureFlagsOptions(): FeatureFlagsResolvedOptions | Promise<FeatureFlagsResolvedOptions>;
}

export interface FeatureFlagsModuleAsyncOptions {
  imports?: ClassType[];
  inject?: Token[];
  useFactory?: (...args: any[]) => FeatureFlagsResolvedOptions | Promise<FeatureFlagsResolvedOptions>;
  useClass?: ClassType<FeatureFlagsOptionsFactory>;
  useExisting?: Token<FeatureFlagsOptionsFactory>;
  /** See `FeatureFlagsModuleOptions.global`. Decided at definition time. */
  global?: boolean;
}

export interface NormalizedFeatureFlagsOptions {
  catalog: FeatureFlagCatalog;
  cacheTtlMs: number;
  seed: boolean;
  unknownFlagEnabled: boolean;
  denial: {
    httpStatus: number;
    graphqlCode: string;
    exposeHttp: boolean;
    exposeGraphql: boolean;
  };
  contextResolver: FeatureContextResolver;
}
