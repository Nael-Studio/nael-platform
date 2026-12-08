import { splitPermission } from './catalog';
import type { PermissionMatcher } from './interfaces';

/**
 * Default matcher: an exact grant, `*` / `*:*` (everything), or `resource:*`
 * (every action on that resource).
 *
 * Wrap it to add application rules, e.g. "`x:manage` implies `x:read`":
 *
 * ```ts
 * const matcher: PermissionMatcher = (granted, required) => {
 *   if (defaultPermissionMatcher(granted, required)) return true;
 *   const { resource, action } = splitPermission(required);
 *   return action === 'read' && granted.has(`${resource}:manage`);
 * };
 * ```
 */
export const defaultPermissionMatcher: PermissionMatcher = (granted, required) => {
  if (granted.has(required) || granted.has('*') || granted.has('*:*')) {
    return true;
  }
  const { resource, action } = splitPermission(required);
  return action !== undefined && granted.has(`${resource}:*`);
};
