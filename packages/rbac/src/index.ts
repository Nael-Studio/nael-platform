export {
  RBAC_OPTIONS,
  RBAC_STORE,
  REQUIRED_PERMISSIONS_METADATA_KEY,
  PERMISSION_SCOPE_METADATA_KEY,
  DEFAULT_CACHE_TTL_MS,
} from './constants';
export { RbacCatalog, defineRbacCatalog, splitPermission, type RbacCatalogInput } from './catalog';
export { defaultPermissionMatcher } from './matcher';
export {
  RequirePermission,
  PermissionScope,
  type PermissionScopeOptions,
  type PermissionScopeSource,
  type PermissionScopeBinding,
} from './decorators';
export { readPermissionRequirement, type PermissionRequirement } from './metadata';
export {
  readPath,
  resolveScopeFromArgs,
  resolveScopeFromHttp,
  type HttpScopeSources,
} from './scope';
export {
  RbacService,
  type CreateRoleInput,
  type UpdateRoleInput,
  type RbacActorOptions,
} from './rbac.service';
export { PermissionsGuard, registerPermissionsGuard, resetPermissionsGuardRegistration } from './guard';
export {
  rbacPermissionsResolver,
  rbacRolesResolver,
  createRbacAuthorization,
  type RbacAuthorizationBridge,
  type RbacAuthorizationAdapterOptions,
} from './auth-adapter';
export { RbacModule, normalizeRbacOptions } from './module';
export { InMemoryRbacStore } from './stores/in-memory.store';
export {
  MongoRbacStore,
  createMongoRbacStoreFromOrm,
  type MongoRbacStoreOptions,
  type MongoDatabaseLike,
  type MongoCollectionLike,
} from './stores/mongo.store';
export type {
  RbacScope,
  PermissionDefinition,
  SystemRoleDefinition,
  RbacRole,
  RbacRoleAssignment,
  RbacAssignmentFilter,
  RbacStore,
  RbacSubject,
  PermissionMatcher,
  SuperAdminOptions,
  RbacModuleOptions,
  RbacModuleAsyncOptions,
  NormalizedRbacOptions,
} from './interfaces';
