import { Module, type ClassType, type Provider } from '@nl-framework/core';
import { registerHttpGuard } from '@nl-framework/http';
import { registerGraphqlGuard } from '@nl-framework/graphql';
import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DENIAL_GRAPHQL_CODE,
  DEFAULT_DENIAL_HTTP_STATUS,
  FEATURE_FLAGS_OPTIONS,
  FEATURE_FLAG_STORE,
} from './constants';
import { FeatureFlagsService } from './feature-flags.service';
import { FeatureGuard, defaultFeatureContextResolver } from './feature.guard';
import type {
  FeatureFlagStore,
  FeatureFlagStoreProvider,
  FeatureFlagsModuleAsyncOptions,
  FeatureFlagsModuleOptions,
  FeatureFlagsOptionsFactory,
  FeatureFlagsResolvedOptions,
  NormalizedFeatureFlagsOptions,
} from './interfaces';
import { InMemoryFeatureFlagStore } from './stores/in-memory.store';

/** What the `forRootAsync` factory resolved to; feeds the options and store providers. */
const RESOLVED_OPTIONS = Symbol('@nl-framework/feature-flags/resolved-options');

const isStoreProvider = (value: unknown): value is FeatureFlagStoreProvider =>
  Boolean(value) && typeof (value as FeatureFlagStoreProvider).useFactory === 'function';

export const normalizeFeatureFlagsOptions = (
  options: FeatureFlagsResolvedOptions | FeatureFlagsModuleOptions,
): NormalizedFeatureFlagsOptions => {
  const catalog = options.catalog ?? [];
  const seen = new Set<string>();
  for (const definition of catalog) {
    if (!definition?.key) {
      throw new Error('FeatureFlagsModule: every catalog entry needs a non-empty "key".');
    }
    if (seen.has(definition.key)) {
      throw new Error(`FeatureFlagsModule: duplicate catalog key "${definition.key}".`);
    }
    seen.add(definition.key);
  }

  const expose = options.denial?.exposeFeatureKey;
  return {
    catalog,
    cacheTtlMs: Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS),
    seed: options.seed ?? true,
    unknownFlagEnabled: options.unknownFlagEnabled ?? true,
    denial: {
      httpStatus: options.denial?.httpStatus ?? DEFAULT_DENIAL_HTTP_STATUS,
      graphqlCode: options.denial?.graphqlCode ?? DEFAULT_DENIAL_GRAPHQL_CODE,
      exposeHttp: typeof expose === 'object' ? (expose.http ?? false) : (expose ?? false),
      exposeGraphql: typeof expose === 'object' ? (expose.graphql ?? true) : (expose ?? true),
    },
    contextResolver: options.contextResolver ?? defaultFeatureContextResolver,
  };
};

let guardRegistered = false;

/**
 * Registers `FeatureGuard` as a global HTTP and GraphQL guard (idempotent).
 * Global guards run in registration order: call this after the auth guard is
 * registered so user targeting can see the signed-in user.
 */
export const registerFeatureGuard = (): void => {
  if (guardRegistered) return;
  registerHttpGuard(FeatureGuard);
  registerGraphqlGuard(FeatureGuard);
  guardRegistered = true;
};

/** Forgets the global registration flag (for tests that clear the guard registries). */
export const resetFeatureGuard = (): void => {
  guardRegistered = false;
};

const EXPORTS = [FeatureFlagsService, FeatureGuard, FEATURE_FLAGS_OPTIONS, FEATURE_FLAG_STORE];

export class FeatureFlagsModule {
  /**
   * Feature flags with a static configuration.
   *
   * ```ts
   * FeatureFlagsModule.forRoot({
   *   catalog: [{ key: 'reports', description: 'Reporting area' }],
   *   store: mongoFeatureFlagStore(),
   *   global: true,
   * })
   * ```
   */
  static forRoot(options: FeatureFlagsModuleOptions): ClassType {
    const normalized = normalizeFeatureFlagsOptions(options);
    const store = options.store;

    const storeProvider: Provider = isStoreProvider(store)
      ? { provide: FEATURE_FLAG_STORE, useFactory: store.useFactory, inject: store.inject ?? [] }
      : { provide: FEATURE_FLAG_STORE, useValue: store ?? new InMemoryFeatureFlagStore() };

    if (options.global) {
      registerFeatureGuard();
    }

    @Module({
      providers: [
        { provide: FEATURE_FLAGS_OPTIONS, useValue: normalized },
        storeProvider,
        FeatureFlagsService,
        FeatureGuard,
      ],
      // Eager, so the catalog is seeded at startup rather than on first use.
      bootstrap: [FeatureFlagsService],
      exports: EXPORTS,
    })
    class FeatureFlagsRootModule {}

    return FeatureFlagsRootModule;
  }

  /**
   * Feature flags whose options (and store) come from DI, e.g. an ORM
   * connection:
   *
   * ```ts
   * FeatureFlagsModule.forRootAsync({
   *   inject: [getConnectionToken()],
   *   useFactory: (connection: OrmConnection) => ({
   *     catalog,
   *     store: new MongoFeatureFlagStore({ connection }),
   *   }),
   * })
   * ```
   */
  static forRootAsync(options: FeatureFlagsModuleAsyncOptions): ClassType {
    const resolvedProvider: Provider = options.useFactory
      ? {
          provide: RESOLVED_OPTIONS,
          useFactory: async (...args: unknown[]) => options.useFactory!(...args),
          inject: options.inject ?? [],
        }
      : (() => {
          const target = options.useExisting ?? options.useClass;
          if (!target) {
            throw new Error(
              'FeatureFlagsModule.forRootAsync requires useFactory, useClass, or useExisting.',
            );
          }
          return {
            provide: RESOLVED_OPTIONS,
            useFactory: async (factory: FeatureFlagsOptionsFactory) =>
              factory.createFeatureFlagsOptions(),
            inject: [target],
          } satisfies Provider;
        })();

    const extraProviders: Provider[] =
      !options.useFactory && !options.useExisting && options.useClass
        ? [{ provide: options.useClass, useClass: options.useClass }]
        : [];

    if (options.global) {
      registerFeatureGuard();
    }

    @Module({
      imports: options.imports ?? [],
      providers: [
        resolvedProvider,
        ...extraProviders,
        {
          provide: FEATURE_FLAGS_OPTIONS,
          useFactory: (resolved: FeatureFlagsResolvedOptions) => normalizeFeatureFlagsOptions(resolved),
          inject: [RESOLVED_OPTIONS],
        },
        {
          provide: FEATURE_FLAG_STORE,
          useFactory: (resolved: FeatureFlagsResolvedOptions): FeatureFlagStore =>
            resolved.store ?? new InMemoryFeatureFlagStore(),
          inject: [RESOLVED_OPTIONS],
        },
        FeatureFlagsService,
        FeatureGuard,
      ],
      bootstrap: [FeatureFlagsService],
      exports: EXPORTS,
    })
    class FeatureFlagsRootAsyncModule {}

    return FeatureFlagsRootAsyncModule;
  }
}
