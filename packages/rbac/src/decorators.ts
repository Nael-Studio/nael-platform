import { SetMetadata, type CustomDecorator } from '@nl-framework/core';
import { PERMISSION_SCOPE_METADATA_KEY, REQUIRED_PERMISSIONS_METADATA_KEY } from './constants';

/**
 * Where `@PermissionScope` reads the scope id from.
 * - `auto` (default): GraphQL arguments; for HTTP the route param, query
 *   string and body are all consulted and must agree (a conflict denies).
 * - `args`: GraphQL arguments only.
 * - `param` / `query` / `body`: that HTTP source only.
 */
export type PermissionScopeSource = 'auto' | 'args' | 'param' | 'query' | 'body';

export interface PermissionScopeOptions {
  /** Scope type the id belongs to, e.g. `project`. */
  type: string;
  source?: PermissionScopeSource;
}

export interface PermissionScopeBinding {
  /** Argument name or dotted path, e.g. `projectId` or `input.projectId`. */
  path: string;
  type: string;
  source: PermissionScopeSource;
}

/**
 * Requires the caller to hold **all** of the listed permissions. Class- or
 * method-level; a method-level declaration replaces the class-level one.
 *
 * ```ts
 * @RequirePermission('project:read')
 * @RequirePermission('project:read', 'project:manage-members') // ALL-of
 * ```
 */
export const RequirePermission = (...permissions: string[]): CustomDecorator => {
  const keys = permissions.map((permission) => permission?.trim()).filter(Boolean) as string[];
  if (!keys.length) {
    throw new Error('@RequirePermission needs at least one permission key.');
  }
  return SetMetadata(REQUIRED_PERMISSIONS_METADATA_KEY, keys);
};

/**
 * Evaluates the handler's `@RequirePermission` against the scope named by one
 * of its arguments, so assignments on that resource count as well as global
 * ones. When the argument is missing or blank the request is denied; it never
 * falls back to a global-only check.
 *
 * ```ts
 * @RequirePermission('project:manage-members')
 * @PermissionScope('input.projectId', { type: 'project' })   // GraphQL arg
 *
 * @RequirePermission('project:read')
 * @PermissionScope('projectId', { type: 'project', source: 'param' }) // HTTP /projects/:projectId
 * ```
 */
export function PermissionScope(path: string, options: PermissionScopeOptions | string): CustomDecorator {
  const normalized = typeof options === 'string' ? { type: options } : options;
  const trimmedPath = path?.trim();
  const type = normalized?.type?.trim();
  if (!trimmedPath) {
    throw new Error('@PermissionScope needs an argument path.');
  }
  if (!type) {
    throw new Error('@PermissionScope needs a scope type.');
  }
  const binding: PermissionScopeBinding = {
    path: trimmedPath,
    type,
    source: normalized.source ?? 'auto',
  };
  return SetMetadata(PERMISSION_SCOPE_METADATA_KEY, binding);
}
