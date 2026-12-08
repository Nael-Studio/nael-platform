const paramPattern = /:([A-Za-z0-9_]+)/g;
const wildcardPattern = /\/\*([A-Za-z0-9_]*)$/;

export interface RouteMatcher {
  regex: RegExp;
  paramNames: string[];
  /** Name of the trailing catch-all param (`/files/*path` -> `path`), if any. */
  wildcard?: string;
  /** Literal characters before the first param/wildcard; longer = more specific. */
  staticPrefixLength: number;
}

const escapeLiteral = (value: string): string => value.replace(/[.+?^${}()|[\]\\*]/g, '\\$&');

/**
 * Compile a route path. `:name` matches one segment (`[^/]+`). A trailing
 * `/*name` matches the rest of the path, slashes included (at least one
 * character); a bare `/*` exposes it as the `'*'` param.
 */
export const createRouteMatcher = (path: string): RouteMatcher => {
  const paramNames: string[] = [];
  let wildcard: string | undefined;
  let base = path;

  const wildcardMatch = wildcardPattern.exec(path);
  if (wildcardMatch) {
    wildcard = wildcardMatch[1] || '*';
    base = path.slice(0, wildcardMatch.index);
  }
  if (base.includes('*')) {
    throw new Error(
      `Invalid route path "${path}": a wildcard is only allowed as the final segment (e.g. "/files/*path")`,
    );
  }

  let staticPrefixLength = base.length;
  let pattern = '';
  let lastIndex = 0;
  for (const match of base.matchAll(paramPattern)) {
    if (paramNames.length === 0) {
      staticPrefixLength = match.index;
    }
    pattern += escapeLiteral(base.slice(lastIndex, match.index)) + '([^/]+)';
    paramNames.push(match[1]!);
    lastIndex = match.index + match[0].length;
  }
  pattern += escapeLiteral(base.slice(lastIndex));

  if (wildcard) {
    pattern += '/(.+)';
    paramNames.push(wildcard);
  }

  return { regex: new RegExp(`^${pattern}$`), paramNames, wildcard, staticPrefixLength };
};

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * Decode a catch-all remainder segment by segment. An encoded slash (`%2F`)
 * inside a segment stays encoded so segment boundaries survive decoding.
 */
const decodeWildcard = (value: string): string =>
  value
    .split('/')
    .map((segment) => safeDecode(segment).replace(/\//g, '%2F'))
    .join('/');

export const extractParams = (
  matcher: RouteMatcher,
  actual: string,
): Record<string, string> | null => {
  const match = matcher.regex.exec(actual);
  if (!match) {
    return null;
  }

  return matcher.paramNames.reduce<Record<string, string>>((acc, name, index) => {
    const raw = match[index + 1] ?? '';
    const isWildcard = matcher.wildcard !== undefined && index === matcher.paramNames.length - 1;
    acc[name] = isWildcard ? decodeWildcard(raw) : safeDecode(raw);
    return acc;
  }, {});
};
