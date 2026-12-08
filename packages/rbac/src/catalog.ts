import type { PermissionDefinition, SystemRoleDefinition } from './interfaces';

export interface RbacCatalogInput {
  permissions: Array<PermissionDefinition | string>;
  /** Built-in roles, upserted at boot and immutable through the service. */
  roles?: SystemRoleDefinition[];
}

const WILDCARDS = new Set(['*', '*:*']);

/** Splits `resource:action`; a key without `:` is all resource. */
export const splitPermission = (key: string): { resource: string; action: string | undefined } => {
  const index = key.indexOf(':');
  return index >= 0
    ? { resource: key.slice(0, index), action: key.slice(index + 1) }
    : { resource: key, action: undefined };
};

/**
 * The application's permission vocabulary: every grantable key with its
 * description and group, plus optional built-in roles.
 */
export class RbacCatalog {
  private readonly byKey = new Map<string, PermissionDefinition>();
  private readonly resources = new Set<string>();
  readonly roles: readonly SystemRoleDefinition[];

  constructor(input: RbacCatalogInput) {
    for (const entry of input.permissions) {
      const definition = typeof entry === 'string' ? { key: entry } : { ...entry };
      const key = definition.key?.trim();
      if (!key) {
        throw new Error('RbacCatalog: permission keys must be non-empty strings.');
      }
      if (WILDCARDS.has(key) || key.endsWith(':*')) {
        throw new Error(`RbacCatalog: "${key}" is a wildcard; list concrete permissions only.`);
      }
      if (this.byKey.has(key)) {
        throw new Error(`RbacCatalog: duplicate permission "${key}".`);
      }
      definition.key = key;
      this.byKey.set(key, definition);
      this.resources.add(splitPermission(key).resource);
    }

    const roleIds = new Set<string>();
    for (const role of input.roles ?? []) {
      if (!role.id?.trim()) {
        throw new Error('RbacCatalog: system roles need an id.');
      }
      if (roleIds.has(role.id)) {
        throw new Error(`RbacCatalog: duplicate system role "${role.id}".`);
      }
      roleIds.add(role.id);
      const unknown = role.permissions.filter((permission) => !this.isGrantable(permission));
      if (unknown.length) {
        throw new Error(
          `RbacCatalog: system role "${role.id}" grants unknown permission(s): ${unknown.join(', ')}.`,
        );
      }
    }
    this.roles = (input.roles ?? []).map((role) => ({ ...role, permissions: [...role.permissions] }));
  }

  /** Every permission, in declaration order. */
  list(): PermissionDefinition[] {
    return [...this.byKey.values()].map((definition) => ({ ...definition }));
  }

  keys(): string[] {
    return [...this.byKey.keys()];
  }

  get(key: string): PermissionDefinition | undefined {
    const definition = this.byKey.get(key);
    return definition ? { ...definition } : undefined;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  /** Permissions bucketed by `group` (ungrouped ones under `''`). */
  groups(): Map<string, PermissionDefinition[]> {
    const groups = new Map<string, PermissionDefinition[]>();
    for (const definition of this.byKey.values()) {
      const group = definition.group ?? '';
      const bucket = groups.get(group) ?? [];
      bucket.push({ ...definition });
      groups.set(group, bucket);
    }
    return groups;
  }

  /**
   * Whether a role may carry this grant: a catalog key, `*` / `*:*`, or
   * `resource:*` for a resource the catalog knows.
   */
  isGrantable(grant: string): boolean {
    if (this.byKey.has(grant) || WILDCARDS.has(grant)) {
      return true;
    }
    if (grant.endsWith(':*')) {
      return this.resources.has(grant.slice(0, -2));
    }
    return false;
  }
}

/**
 * Declares the permission catalog.
 *
 * ```ts
 * export const catalog = defineRbacCatalog({
 *   permissions: [
 *     { key: 'project:read', description: 'View projects', group: 'Projects' },
 *     { key: 'project:manage-members', description: 'Manage project members', group: 'Projects' },
 *   ],
 *   roles: [{ id: 'admin', name: 'Administrator', permissions: ['*'] }],
 * });
 * ```
 */
export const defineRbacCatalog = (input: RbacCatalogInput): RbacCatalog => new RbacCatalog(input);
