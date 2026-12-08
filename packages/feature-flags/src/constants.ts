/** Normalized `FeatureFlagsModuleOptions`. */
export const FEATURE_FLAGS_OPTIONS = Symbol.for('@nl-framework/feature-flags/options');
/** The active `FeatureFlagStore`. */
export const FEATURE_FLAG_STORE = Symbol.for('@nl-framework/feature-flags/store');

/** Metadata key written by `@RequireFeature`. */
export const REQUIRE_FEATURE_METADATA_KEY = Symbol.for('@nl-framework/feature-flags/require');
/** Metadata key written by `@FeatureExempt`. */
export const FEATURE_EXEMPT_METADATA_KEY = Symbol.for('@nl-framework/feature-flags/exempt');

export const DEFAULT_CACHE_TTL_MS = 15_000;
export const DEFAULT_COLLECTION = 'feature_flags';
export const DEFAULT_DENIAL_HTTP_STATUS = 404;
export const DEFAULT_DENIAL_GRAPHQL_CODE = 'FEATURE_DISABLED';
