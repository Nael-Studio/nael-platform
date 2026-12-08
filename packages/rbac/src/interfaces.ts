import type { ClassType, Provider, Token } from '@nl-framework/core';
import type { RbacCatalog } from './catalog';
import type { RbacAuthorizationBridge } from './auth-adapter';

/**
 * A resource a role can be granted on, e.g. `{ type: 'project', id: 'p-42' }`.
 * Assignments without a scope are *global* and apply to every scope.
 */
export interface RbacScope {
  type: string;
  id: string;
}

/** A permission key plus the human-readable metadata a roles editor shows. */
export interface PermissionDefinition {
  /** Unique key, conventionally `resource:action` (e.g. `project:read`). */
  key: string;
  description?: string;
  /** Free-form grouping label for UIs (e.g. `Projects`). */
  group?: string;
}

/**
 * A role shipped with the application. System roles are upserted into the
 * store at boot (permissions re-synced every time) and cannot be edited or
 * deleted through {@link RbacService}.
 */
export interface SystemRoleDefinition {
  /** Stable id; also what `@Roles(...)` sees through the auth adapter. */
  id: string;
  name: string;
  description?: string;
  permissions: string[];
}

export interface RbacRole {
  id: string;
  name: string;
  description?: string;
  /** Granted permission keys. Wildcards (`*`, `resource:*`) are kept as-is. */
  permissions: string[];
  /** True for roles defined in the catalog; immutable through the service. */
  system: boolean;
  createdAt: Date;
  updatedAt: Date;
  createdBy?: string;
  updatedBy?: string;
}

export interface RbacRoleAssignment {
  id: string;
  /** The user / principal id (Better Auth `user.id`). */
  principalId: string;
  roleId: string;
  /** `null` for a global assignment. */
  scope: RbacScope | null;
  assignedAt: Date;
  assignedBy?: string;
}

/**
 * Assignment query. `scope` semantics:
 * - `undefined` — any scope (and global);
 * - `null` — global assignments only;
 * - a scope — that scope only, plus global ones when `includeGlobal` is set.
 */
export interface RbacAssignmentFilter {
  principalId?: string;
  roleId?: string;
  scope?: RbacScope | null;
  includeGlobal?: boolean;
}

/**
 * Persistence for roles and assignments. Implementations must treat
 * `(principalId, roleId, scope)` as unique.
 */
export interface RbacStore {
  /** Optional setup (indexes, connections); called once from `onModuleInit`. */
  init?(): Promise<void>;

  listRoles(): Promise<RbacRole[]>;
  findRoleById(id: string): Promise<RbacRole | null>;
  findRoleByName(name: string): Promise<RbacRole | null>;
  findRolesByIds(ids: string[]): Promise<RbacRole[]>;
  /** Insert or replace by `id`. */
  saveRole(role: RbacRole): Promise<RbacRole>;
  deleteRole(id: string): Promise<boolean>;

  findAssignments(filter: RbacAssignmentFilter): Promise<RbacRoleAssignment[]>;
  /** Insert unless an assignment with the same principal/role/scope exists; returns the stored one. */
  saveAssignment(assignment: RbacRoleAssignment): Promise<RbacRoleAssignment>;
  /** Deletes matching assignments; `scope` follows {@link RbacAssignmentFilter} (no `includeGlobal`). */
  deleteAssignments(filter: RbacAssignmentFilter): Promise<number>;
}

/**
 * Who is asking. A bare string is a user id; pass the user object when you
 * have it so email-based super-admins are recognised.
 */
export type RbacSubject =
  | string
  | { id: string; email?: string | null; emailVerified?: boolean | null };

/** Decides whether a set of grants satisfies one required permission. */
export type PermissionMatcher = (granted: ReadonlySet<string>, required: string) => boolean;

export interface SuperAdminOptions {
  /**
   * Case-insensitive email addresses that pass every permission check. Only a
   * verified email counts (`user.emailVerified === true`) unless
   * {@link requireVerifiedEmail} is turned off.
   */
  emails?: string[];
  /**
   * Require `emailVerified === true` before an email grants super-admin.
   * Default `true`. Turn it off only when every sign-in path guarantees the
   * address belongs to the user (e.g. a single-tenant SSO provider).
   */
  requireVerifiedEmail?: boolean;
  /** User ids that pass every permission check. */
  userIds?: string[];
}

export interface RbacModuleOptions {
  /** Permission catalog (see `defineRbacCatalog`). A plain array of definitions is also accepted. */
  catalog: RbacCatalog | PermissionDefinition[];
  /** Persistence; defaults to an in-memory store (tests / single-process demos only). */
  store?: RbacStore;
  /**
   * Break-glass administrators. A string array is read as emails. Super-admins
   * pass every check, including scoped ones, but never identity-only permissions.
   */
  superAdmins?: string[] | SuperAdminOptions;
  /** TTL of the per-user effective-permission cache. `0` disables caching. Default 5000. */
  cacheTtlMs?: number;
  /** Reject role permissions that are not in the catalog (wildcards allowed). Default `true`. */
  strictCatalog?: boolean;
  /** Replace the default wildcard matcher (`*`, `*:*`, `resource:*`). */
  matcher?: PermissionMatcher;
  /**
   * Grants derived from *who* the caller is rather than from roles, e.g. a
   * worker service account. Evaluated on every check (not cached).
   */
  identityPermissions?: (subject: { id: string; email?: string | null }) => string[] | Promise<string[]>;
  /**
   * Permissions that only {@link identityPermissions} can grant: role grants,
   * wildcards and super-admin status never satisfy them.
   */
  identityOnlyPermissions?: string[];
  /** Register `PermissionsGuard` as a global HTTP + GraphQL guard. Default `false`. */
  registerGlobalGuard?: boolean;
  /** Bind a bridge created with `createRbacAuthorization()` at boot. */
  authorizationBridge?: RbacAuthorizationBridge;
}

export interface RbacModuleAsyncOptions {
  imports?: ClassType[];
  inject?: Token[];
  useFactory: (...args: any[]) => RbacModuleOptions | Promise<RbacModuleOptions>;
  /** Extra providers made available to the factory. */
  providers?: Provider[];
  /** Same as {@link RbacModuleOptions.registerGlobalGuard}; needed up-front because guards register at module definition. */
  registerGlobalGuard?: boolean;
}

export interface NormalizedRbacOptions {
  catalog: RbacCatalog;
  superAdminEmails: ReadonlySet<string>;
  superAdminUserIds: ReadonlySet<string>;
  superAdminRequireVerifiedEmail: boolean;
  cacheTtlMs: number;
  strictCatalog: boolean;
  matcher: PermissionMatcher;
  identityPermissions?: RbacModuleOptions['identityPermissions'];
  identityOnlyPermissions: ReadonlySet<string>;
  authorizationBridge?: RbacAuthorizationBridge;
}
