export {
  FeatureFlagsModule,
  normalizeFeatureFlagsOptions,
  registerFeatureGuard,
  resetFeatureGuard,
} from './module';
export {
  FeatureFlagsService,
  FeatureFlagNotFoundError,
  recordFromDefinition,
} from './feature-flags.service';
export { FeatureGuard, defaultFeatureContextResolver } from './feature.guard';
export { RequireFeature, FeatureExempt, getRequiredFeature } from './decorators';
export { evaluateFeatureFlag, rolloutBucket } from './evaluate';
export { InMemoryFeatureFlagStore } from './stores/in-memory.store';
export {
  MongoFeatureFlagStore,
  mongoFeatureFlagStore,
  type MongoFeatureFlagStoreOptions,
  type MongoFeatureFlagStoreProviderOptions,
  type FeatureFlagCollection,
  type FeatureFlagDatabase,
} from './stores/mongo.store';
export {
  FEATURE_FLAGS_OPTIONS,
  FEATURE_FLAG_STORE,
  REQUIRE_FEATURE_METADATA_KEY,
  FEATURE_EXEMPT_METADATA_KEY,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DENIAL_GRAPHQL_CODE,
  DEFAULT_DENIAL_HTTP_STATUS,
} from './constants';
export type {
  FeatureFlagContext,
  FeatureFlagTargeting,
  FeatureFlagDefinition,
  FeatureFlagCatalog,
  FeatureFlagRecord,
  FeatureFlagPatch,
  FeatureFlagStore,
  FeatureFlagStoreProvider,
  FeatureDenialOptions,
  FeatureContextResolver,
  FeatureFlagsModuleOptions,
  FeatureFlagsModuleAsyncOptions,
  FeatureFlagsOptionsFactory,
  FeatureFlagsResolvedOptions,
  NormalizedFeatureFlagsOptions,
} from './interfaces';
