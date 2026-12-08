import { DiscoveryService, Inject, Injectable, type OnModuleInit } from '@nl-framework/core';
import { RBAC_OPTIONS, RBAC_STORE, REQUIRED_PERMISSIONS_METADATA_KEY } from './constants';
import type {
  NormalizedRbacOptions,
  PermissionDefinition,
  RbacAssignmentFilter,
  RbacRole,
  RbacRoleAssignment,
  RbacScope,
  RbacStore,
  RbacSubject,
} from './interfaces';
import { normalizeScope, scopeKey } from './scope';

export interface CreateRoleInput {
  name: string;
  description?: string;
  permissions: string[];
  /** Optional explicit id; a UUID is generated otherwise. */
  id?: string;
}

export interface UpdateRoleInput {
  name?: string;
  /** `null` clears the description. */
  description?: string | null;
  permissions?: string[];
}

export interface RbacActorOptions {
  /** Who made the change, recorded on the role or assignment. */
  actorId?: string;
}

interface CacheEntry {
  expiresAt: number;
  permissions: string[];
}

const toSubject = (
  subject: RbacSubject,
): { id: string; email?: string | null; emailVerified?: boolean | null } =>
  typeof subject === 'string' ? { id: subject } : subject;

/**
 * Roles, assignments and permission checks.
 *
 * Effective permissions for `(user, scope)` are the union of the user's
 * **global** assignments and, when a scope is given, the assignments on
 * exactly that scope. Omitting the scope never promotes a scoped role into a
 * global permission. Results are cached for `cacheTtlMs`; every write through
 * this service clears the cache (writes made directly against the store become
 * visible after the TTL).
 */
@Injectable()
export class RbacService implements OnModuleInit {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    @Inject(RBAC_OPTIONS) private readonly options: NormalizedRbacOptions,
    @Inject(RBAC_STORE) private readonly store: RbacStore,
    private readonly discovery?: DiscoveryService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.store.init?.();
    await this.syncSystemRoles();
    this.options.authorizationBridge?.bind(this);
    this.warnAboutUnknownDecoratedPermissions();
  }

  // --- Catalog -------------------------------------------------------------

  /** The permission catalog, in declaration order. */
  listPermissions(): PermissionDefinition[] {
    return this.options.catalog.list();
  }

  get catalog() {
    return this.options.catalog;
  }

  // --- Roles ---------------------------------------------------------------

  listRoles(): Promise<RbacRole[]> {
    return this.store.listRoles();
  }

  findRole(id: string): Promise<RbacRole | null> {
    return this.store.findRoleById(id);
  }

  findRoleByName(name: string): Promise<RbacRole | null> {
    return this.store.findRoleByName(name);
  }

  async createRole(input: CreateRoleInput, options: RbacActorOptions = {}): Promise<RbacRole> {
    const name = this.requireName(input.name);
    if (await this.store.findRoleByName(name)) {
      throw new Error(`A role named "${name}" already exists.`);
    }
    const id = input.id?.trim() || crypto.randomUUID();
    if (await this.store.findRoleById(id)) {
      throw new Error(`A role with id "${id}" already exists.`);
    }
    const now = new Date();
    const role = await this.store.saveRole({
      id,
      name,
      description: input.description,
      permissions: this.validatePermissions(input.permissions),
      system: false,
      createdAt: now,
      updatedAt: now,
      createdBy: options.actorId,
      updatedBy: options.actorId,
    });
    this.invalidateCache();
    return role;
  }

  async updateRole(id: string, input: UpdateRoleInput, options: RbacActorOptions = {}): Promise<RbacRole> {
    const role = await this.requireMutableRole(id);
    if (input.name !== undefined) {
      const name = this.requireName(input.name);
      const clash = await this.store.findRoleByName(name);
      if (clash && clash.id !== id) {
        throw new Error(`A role named "${name}" already exists.`);
      }
      role.name = name;
    }
    if (input.description !== undefined) {
      role.description = input.description ?? undefined;
    }
    if (input.permissions !== undefined) {
      role.permissions = this.validatePermissions(input.permissions);
    }
    role.updatedAt = new Date();
    role.updatedBy = options.actorId;
    const saved = await this.store.saveRole(role);
    this.invalidateCache();
    return saved;
  }

  /** Deletes a custom role and every assignment of it. */
  async deleteRole(id: string): Promise<boolean> {
    await this.requireMutableRole(id);
    await this.store.deleteAssignments({ roleId: id });
    const deleted = await this.store.deleteRole(id);
    this.invalidateCache();
    return deleted;
  }

  // --- Assignments ---------------------------------------------------------

  /**
   * Grants a role to a principal, globally or on one scope. Idempotent: the
   * existing assignment is returned when it already exists.
   */
  async assignRole(
    principalId: string,
    roleId: string,
    scope?: RbacScope | null,
    options: RbacActorOptions = {},
  ): Promise<RbacRoleAssignment> {
    const principal = this.requirePrincipal(principalId);
    const normalizedScope = normalizeScope(scope);
    if (!(await this.store.findRoleById(roleId))) {
      throw new Error(`Role "${roleId}" not found.`);
    }
    const assignment = await this.store.saveAssignment({
      id: crypto.randomUUID(),
      principalId: principal,
      roleId,
      scope: normalizedScope,
      assignedAt: new Date(),
      assignedBy: options.actorId,
    });
    this.invalidateCache();
    return assignment;
  }

  /** Removes one assignment; `scope` omitted means the global assignment. */
  async unassignRole(principalId: string, roleId: string, scope?: RbacScope | null): Promise<boolean> {
    const removed = await this.store.deleteAssignments({
      principalId: this.requirePrincipal(principalId),
      roleId,
      scope: normalizeScope(scope),
    });
    this.invalidateCache();
    return removed > 0;
  }

  /** Removes every assignment a principal holds (e.g. on user deletion). */
  async revokeAll(principalId: string): Promise<number> {
    const removed = await this.store.deleteAssignments({ principalId: this.requirePrincipal(principalId) });
    this.invalidateCache();
    return removed;
  }

  listAssignments(filter: RbacAssignmentFilter = {}): Promise<RbacRoleAssignment[]> {
    return this.store.findAssignments({
      ...filter,
      scope: filter.scope === undefined ? undefined : normalizeScope(filter.scope),
    });
  }

  /** Roles that apply to a principal: global ones plus those on `scope`. */
  async rolesFor(subject: RbacSubject, scope?: RbacScope | null): Promise<RbacRole[]> {
    const { id } = toSubject(subject);
    if (!id) {
      return [];
    }
    const assignments = await this.store.findAssignments({
      principalId: id,
      scope: normalizeScope(scope),
      includeGlobal: true,
    });
    const roleIds = [...new Set(assignments.map((assignment) => assignment.roleId))];
    return roleIds.length ? this.store.findRolesByIds(roleIds) : [];
  }

  // --- Checks --------------------------------------------------------------

  isSuperAdmin(subject: RbacSubject): boolean {
    const { id, email, emailVerified } = toSubject(subject);
    if (id && this.options.superAdminUserIds.has(id)) {
      return true;
    }
    if (typeof email !== 'string') {
      return false;
    }
    // An unverified address may belong to anyone who typed it at sign-up.
    if (this.options.superAdminRequireVerifiedEmail && emailVerified !== true) {
      return false;
    }
    // Compared exactly (lowercased only): a padded address is a different account.
    return this.options.superAdminEmails.has(email.toLowerCase());
  }

  /**
   * Effective grants for a subject on a scope (global + that scope), with
   * wildcards left unexpanded, plus identity grants. Super-admins get `*`.
   */
  async permissionsFor(subject: RbacSubject, scope?: RbacScope | null): Promise<string[]> {
    const resolved = toSubject(subject);
    if (!resolved.id) {
      return [];
    }
    const granted = new Set(await this.rolePermissions(resolved.id, normalizeScope(scope)));
    if (this.isSuperAdmin(resolved)) {
      granted.add('*');
    }
    for (const permission of await this.identityPermissions(resolved)) {
      granted.add(permission);
    }
    return [...granted];
  }

  /**
   * Like {@link permissionsFor} but with wildcards expanded against the
   * catalog, so exact-match consumers (auth's `RolesGuard`) see concrete keys.
   */
  async expandedPermissionsFor(subject: RbacSubject, scope?: RbacScope | null): Promise<string[]> {
    const resolved = toSubject(subject);
    const granted = await this.grantSet(resolved, normalizeScope(scope));
    const result = new Set<string>();
    for (const key of this.options.catalog.keys()) {
      if (this.matches(granted, key)) {
        result.add(key);
      }
    }
    for (const permission of granted.identity) {
      result.add(permission);
    }
    return [...result];
  }

  /** True when the subject holds `permission` on `scope` (or globally). */
  can(subject: RbacSubject, permission: string, scope?: RbacScope | null): Promise<boolean> {
    return this.canAll(subject, [permission], scope);
  }

  /** ALL-of check; an empty list is trivially allowed. */
  async canAll(subject: RbacSubject, permissions: string[], scope?: RbacScope | null): Promise<boolean> {
    const resolved = toSubject(subject);
    if (!resolved.id) {
      return false;
    }
    if (!permissions.length) {
      return true;
    }
    const granted = await this.grantSet(resolved, normalizeScope(scope));
    return permissions.every((permission) => this.matches(granted, permission));
  }

  /** Clears cached effective permissions (all users, or one). */
  invalidateCache(principalId?: string): void {
    if (principalId === undefined) {
      this.cache.clear();
      return;
    }
    const prefix = `${principalId}\u0001`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  // --- Internals -----------------------------------------------------------

  private async grantSet(
    subject: { id: string; email?: string | null },
    scope: RbacScope | null,
  ): Promise<{ roles: Set<string>; identity: Set<string>; superAdmin: boolean }> {
    if (!subject.id) {
      return { roles: new Set(), identity: new Set(), superAdmin: false };
    }
    const [roles, identity] = await Promise.all([
      this.rolePermissions(subject.id, scope),
      this.identityPermissions(subject),
    ]);
    return { roles: new Set(roles), identity: new Set(identity), superAdmin: this.isSuperAdmin(subject) };
  }

  private matches(
    granted: { roles: Set<string>; identity: Set<string>; superAdmin: boolean },
    permission: string,
  ): boolean {
    // Identity-only permissions are exact grants from identityPermissions;
    // no role, wildcard or super-admin status can stand in for them.
    if (this.options.identityOnlyPermissions.has(permission)) {
      return granted.identity.has(permission);
    }
    if (granted.superAdmin) {
      return true;
    }
    return (
      this.options.matcher(granted.roles, permission) || this.options.matcher(granted.identity, permission)
    );
  }

  private async identityPermissions(subject: { id: string; email?: string | null }): Promise<string[]> {
    if (!this.options.identityPermissions) {
      return [];
    }
    return (await this.options.identityPermissions(subject)) ?? [];
  }

  /** Union of role grants for `(principal, scope)`, cached; identity-only keys are dropped. */
  private async rolePermissions(principalId: string, scope: RbacScope | null): Promise<string[]> {
    const key = `${principalId}\u0001${scopeKey(scope)}`;
    const ttl = this.options.cacheTtlMs;
    if (ttl > 0) {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.permissions;
      }
    }

    const roles = await this.rolesFor(principalId, scope);
    const permissions = new Set<string>();
    for (const role of roles) {
      for (const permission of role.permissions) {
        if (!this.options.identityOnlyPermissions.has(permission)) {
          permissions.add(permission);
        }
      }
    }
    const result = [...permissions];
    if (ttl > 0) {
      this.cache.set(key, { expiresAt: Date.now() + ttl, permissions: result });
    }
    return result;
  }

  private async syncSystemRoles(): Promise<void> {
    const now = new Date();
    for (const definition of this.options.catalog.roles) {
      const existing = await this.store.findRoleById(definition.id);
      await this.store.saveRole({
        id: definition.id,
        name: definition.name,
        description: definition.description,
        permissions: [...definition.permissions],
        system: true,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        createdBy: existing?.createdBy,
        updatedBy: existing?.updatedBy,
      });
    }
    this.invalidateCache();
  }

  private warnAboutUnknownDecoratedPermissions(): void {
    if (!this.discovery || typeof this.discovery.methodsWithMetadata !== 'function') {
      return;
    }
    const unknown = new Set<string>();
    const record = (meta: unknown) => {
      for (const key of Array.isArray(meta) ? meta : []) {
        if (typeof key === 'string' && !this.options.catalog.has(key) && !this.options.identityOnlyPermissions.has(key)) {
          unknown.add(key);
        }
      }
    };
    try {
      for (const { meta } of this.discovery.methodsWithMetadata<string[]>(REQUIRED_PERMISSIONS_METADATA_KEY)) {
        record(meta);
      }
      for (const { meta } of this.discovery.classesWithMetadata<string[]>(REQUIRED_PERMISSIONS_METADATA_KEY)) {
        record(meta);
      }
    } catch {
      return;
    }
    if (unknown.size) {
      console.warn(
        `[RbacService] @RequirePermission references permission(s) missing from the catalog: ` +
          `${[...unknown].join(', ')}. Only super-admins can pass those checks until they are added.`,
      );
    }
  }

  private requireName(name: string): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
      throw new Error('Role name must not be blank.');
    }
    return trimmed;
  }

  private requirePrincipal(principalId: string): string {
    const trimmed = typeof principalId === 'string' ? principalId.trim() : '';
    if (!trimmed) {
      throw new Error('Principal id must not be blank.');
    }
    return trimmed;
  }

  private async requireMutableRole(id: string): Promise<RbacRole> {
    const role = await this.store.findRoleById(id);
    if (!role) {
      throw new Error(`Role "${id}" not found.`);
    }
    if (role.system) {
      throw new Error(`Role "${role.name}" is a system role and cannot be changed.`);
    }
    return role;
  }

  private validatePermissions(permissions: string[]): string[] {
    const cleaned = [...new Set((permissions ?? []).map((permission) => permission?.trim()).filter(Boolean))] as string[];
    if (this.options.strictCatalog) {
      const unknown = cleaned.filter(
        (permission) =>
          !this.options.catalog.isGrantable(permission) || this.options.identityOnlyPermissions.has(permission),
      );
      if (unknown.length) {
        throw new Error(`Unknown or non-grantable permission(s): ${unknown.join(', ')}.`);
      }
    }
    return cleaned;
  }
}
