/** DI token for the normalized {@link NormalizedRbacOptions}. */
export const RBAC_OPTIONS = Symbol.for('@nl-framework/rbac/options');

/** DI token for the active {@link RbacStore}. */
export const RBAC_STORE = Symbol.for('@nl-framework/rbac/store');

/** Metadata key for the ALL-of permission list written by `@RequirePermission`. */
export const REQUIRED_PERMISSIONS_METADATA_KEY = Symbol.for('@nl-framework/rbac/required-permissions');

/** Metadata key for the scope binding written by `@PermissionScope`. */
export const PERMISSION_SCOPE_METADATA_KEY = Symbol.for('@nl-framework/rbac/permission-scope');

export const DEFAULT_CACHE_TTL_MS = 5_000;

export const DEFAULT_ROLES_COLLECTION = 'rbac_roles';
export const DEFAULT_ASSIGNMENTS_COLLECTION = 'rbac_role_assignments';
