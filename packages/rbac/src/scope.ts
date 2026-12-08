import type { PermissionScopeBinding } from './decorators';
import type { RbacScope } from './interfaces';

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/**
 * Reads a dotted path (`input.projectId`) from a plain object, following own
 * properties only so `__proto__`/`constructor` segments resolve to nothing.
 */
export const readPath = (source: unknown, path: string): unknown => {
  let current: unknown = source;
  for (const segment of path.split('.')) {
    if (!current || typeof current !== 'object' || !hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

/** A usable scope id: a non-blank string or a finite number. */
export const toScopeId = (value: unknown): string | null => {
  if (typeof value === 'string') {
    // Padded ids are refused rather than trimmed: the handler would act on the
    // raw value while the check ran against the trimmed one.
    return value && value.trim() === value ? value : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
};

/** Resolves the scope from GraphQL resolver arguments. */
export const resolveScopeFromArgs = (
  binding: PermissionScopeBinding,
  args: unknown,
): RbacScope | null => {
  if (binding.source !== 'auto' && binding.source !== 'args') {
    return null;
  }
  const id = toScopeId(readPath(args, binding.path));
  return id ? { type: binding.type, id } : null;
};

export interface HttpScopeSources {
  params?: Record<string, string> | null;
  query?: URLSearchParams | Record<string, unknown> | null;
  body?: unknown;
  /** The request carries a body the router left unread (a raw-body route). */
  bodyUnparsed?: boolean;
}

const readQuery = (query: HttpScopeSources['query'], path: string): unknown => {
  if (!query) {
    return undefined;
  }
  if (query instanceof URLSearchParams) {
    const values = query.getAll(path);
    // Repeated keys are ambiguous; refuse rather than guess.
    return values.length === 1 ? values[0] : undefined;
  }
  return readPath(query, path);
};

/**
 * Resolves the scope from an HTTP request. With `auto`, every source that
 * provides a value must agree; conflicting values yield `null` (deny) so the
 * guard can never check one id while the handler acts on another.
 */
export const resolveScopeFromHttp = (
  binding: PermissionScopeBinding,
  sources: HttpScopeSources,
): RbacScope | null => {
  const candidates: unknown[] = [];
  const want = (source: PermissionScopeBinding['source']) =>
    binding.source === source || binding.source === 'auto';

  if (want('param')) {
    candidates.push(sources.params ? readPath(sources.params, binding.path) : undefined);
  }
  if (want('query')) {
    candidates.push(readQuery(sources.query, binding.path));
  }
  if (want('body')) {
    // A body the router did not parse (`@RawBody` routes) can't be checked, and
    // the handler may read the id from it: refuse rather than check param/query only.
    if (sources.bodyUnparsed) {
      return null;
    }
    candidates.push(readPath(sources.body, binding.path));
  }

  const ids = new Set<string>();
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) {
      continue;
    }
    const id = toScopeId(candidate);
    if (!id) {
      return null;
    }
    ids.add(id);
  }
  if (ids.size !== 1) {
    return null;
  }
  const [id] = [...ids];
  return { type: binding.type, id: id! };
};

/** Validates and trims a caller-supplied scope; throws on blank parts. */
export const normalizeScope = (scope: RbacScope | null | undefined): RbacScope | null => {
  if (scope === null || scope === undefined) {
    return null;
  }
  const type = typeof scope.type === 'string' ? scope.type.trim() : '';
  const id = typeof scope.id === 'string' ? scope.id.trim() : '';
  if (!type || !id) {
    throw new Error('RBAC scope needs a non-blank type and id.');
  }
  return { type, id };
};

export const scopeKey = (scope: RbacScope | null): string =>
  scope ? `${scope.type}\u0000${scope.id}` : '';

export const sameScope = (a: RbacScope | null, b: RbacScope | null): boolean =>
  a === null || b === null ? a === b : a.type === b.type && a.id === b.id;
