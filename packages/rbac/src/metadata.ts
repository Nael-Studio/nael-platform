import 'reflect-metadata';
import { PERMISSION_SCOPE_METADATA_KEY, REQUIRED_PERMISSIONS_METADATA_KEY } from './constants';
import type { PermissionScopeBinding } from './decorators';

/**
 * Method-replaces-class lookup, inspecting both the class and its prototype
 * (SetMetadata stores method metadata on the prototype, class metadata on the
 * constructor). Mirrors `readAccessRequirement` in `@nl-framework/auth`.
 */
const readMetadata = <T>(key: symbol, target: object, handlerName?: string | symbol): T | undefined => {
  const targets: object[] = [target];
  if (typeof target === 'function' && (target as { prototype?: object }).prototype) {
    targets.push((target as { prototype: object }).prototype);
  }

  if (handlerName !== undefined) {
    for (const entry of targets) {
      const value = Reflect.getMetadata(key, entry, handlerName) as T | undefined;
      if (value !== undefined) {
        return value;
      }
    }
  }
  for (const entry of targets) {
    const value = Reflect.getMetadata(key, entry) as T | undefined;
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
};

export interface PermissionRequirement {
  /** ALL-of permission keys; empty when the handler is unconstrained. */
  permissions: string[];
  scope?: PermissionScopeBinding;
}

/** Reads the `@RequirePermission` / `@PermissionScope` metadata for a handler. */
export const readPermissionRequirement = (
  target: object,
  handlerName?: string | symbol,
): PermissionRequirement => ({
  permissions: readMetadata<string[]>(REQUIRED_PERMISSIONS_METADATA_KEY, target, handlerName) ?? [],
  scope: readMetadata<PermissionScopeBinding>(PERMISSION_SCOPE_METADATA_KEY, target, handlerName),
});
