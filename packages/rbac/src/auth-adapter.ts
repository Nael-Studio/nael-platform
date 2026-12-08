import type { PermissionsResolver, RolesResolver } from '@nl-framework/auth';
import type { RbacService } from './rbac.service';
import type { RbacScope } from './interfaces';

export interface RbacAuthorizationAdapterOptions {
  /**
   * When set, the tenant id auth's `tenantResolver` derives (e.g. the active
   * organization) is used as a scope of this type, so tenant-scoped
   * assignments count. Unset: only global assignments are consulted.
   */
  tenantScopeType?: string;
}

type ServiceSource = RbacService | (() => RbacService | undefined);

const readSubject = (user: unknown): { id: string; email: string | null; emailVerified: boolean | null } | null => {
  const record = user as { id?: unknown; email?: unknown; emailVerified?: unknown } | null | undefined;
  if (!record || typeof record.id !== 'string' || !record.id) {
    return null;
  }
  return {
    id: record.id,
    email: typeof record.email === 'string' ? record.email : null,
    emailVerified: typeof record.emailVerified === 'boolean' ? record.emailVerified : null,
  };
};

const resolveService = (source: ServiceSource): RbacService => {
  const service = typeof source === 'function' ? source() : source;
  if (!service) {
    throw new Error(
      'RBAC authorization adapter used before RbacService was available. Pass the bridge to ' +
        'RbacModule.forRoot({ authorizationBridge }) or build the resolver from an injected RbacService.',
    );
  }
  return service;
};

const toScope = (options: RbacAuthorizationAdapterOptions, tenantId?: string): RbacScope | null =>
  options.tenantScopeType && tenantId ? { type: options.tenantScopeType, id: tenantId } : null;

/**
 * A `permissionsResolver` for auth's `RolesGuard` / `@Permissions(...)` backed
 * by RBAC. Wildcard grants are expanded against the catalog because
 * `RolesGuard` matches permissions exactly.
 *
 * ```ts
 * BetterAuthModule.forRootAsync({
 *   imports: [RbacModule.forRoot({ catalog })],
 *   inject: [RbacService],
 *   useFactory: (rbac: RbacService) => ({
 *     ...,
 *     authorization: { permissionsResolver: rbacPermissionsResolver(rbac) },
 *   }),
 * });
 * ```
 */
export const rbacPermissionsResolver = (
  source: ServiceSource,
  options: RbacAuthorizationAdapterOptions = {},
): PermissionsResolver =>
  async (_session, user, tenantId) => {
    const subject = readSubject(user);
    if (!subject) {
      return [];
    }
    return resolveService(source).expandedPermissionsFor(subject, toScope(options, tenantId));
  };

/**
 * A `rolesResolver` for auth's `@Roles(...)`: the ids and names of the roles
 * the user holds (global, plus the tenant scope when configured).
 */
export const rbacRolesResolver = (
  source: ServiceSource,
  options: RbacAuthorizationAdapterOptions = {},
): RolesResolver =>
  async (_session, user, tenantId) => {
    const subject = readSubject(user);
    if (!subject) {
      return [];
    }
    const roles = await resolveService(source).rolesFor(subject, toScope(options, tenantId));
    return [...new Set(roles.flatMap((role) => [role.id, role.name]))];
  };

export interface RbacAuthorizationBridge {
  readonly permissionsResolver: PermissionsResolver;
  readonly rolesResolver: RolesResolver;
  /** Called by `RbacService.onModuleInit` when passed as `authorizationBridge`. */
  bind(service: RbacService): void;
}

/**
 * For a synchronous `BetterAuthModule.forRoot`, where `RbacService` cannot be
 * injected: create the bridge up-front, hand its resolvers to auth and the
 * bridge itself to `RbacModule.forRoot({ authorizationBridge })`.
 *
 * ```ts
 * const rbacAuth = createRbacAuthorization();
 * BetterAuthModule.forRoot({ ..., authorization: { permissionsResolver: rbacAuth.permissionsResolver } });
 * RbacModule.forRoot({ catalog, authorizationBridge: rbacAuth });
 * ```
 */
export const createRbacAuthorization = (
  options: RbacAuthorizationAdapterOptions = {},
): RbacAuthorizationBridge => {
  let bound: RbacService | undefined;
  const getter = () => bound;
  return {
    permissionsResolver: rbacPermissionsResolver(getter, options),
    rolesResolver: rbacRolesResolver(getter, options),
    bind(service) {
      bound = service;
    },
  };
};
