import type { RequestContext } from '@nl-framework/http';

export interface BetterAuthHttpTrustedProxyOptions {
  hosts?: string | string[];
  protocols?: string | string[];
}

export interface BetterAuthHttpCorsOptions {
  /**
   * Which origins may call the Better Auth routes cross-origin.
   * - a string: that exact origin is always sent (use `'*'` only with `allowCredentials: false`)
   * - an array: the request's `Origin` is echoed back only when it is in the list
   * - a function: its return value is sent; a falsy return means "not allowed" (no header)
   *
   * When omitted, no `Access-Control-Allow-Origin` header is sent, so only
   * same-origin callers can read responses.
   */
  allowOrigin?:
    | string
    | string[]
    | ((context: RequestContext) => string | null | undefined);
  allowHeaders?:
    | string
    | string[]
    | ((context: RequestContext) => string | string[] | null | undefined);
  allowMethods?:
    | string
    | string[]
    | ((context: RequestContext) => string | string[] | null | undefined);
  allowCredentials?: boolean;
  exposeHeaders?: string | string[];
  maxAge?: number;
}

export interface BetterAuthHttpOptions {
  prefix?: string;
  handleOptions?: boolean;
  cors?: BetterAuthHttpCorsOptions;
  trustedProxy?: BetterAuthHttpTrustedProxyOptions;
}

export interface NormalizedBetterAuthHttpOptions {
  prefix: string;
  handleOptions: boolean;
  cors: {
    /** The origin to allow for this request, or `null` to send no CORS origin header. */
    allowOrigin(context: RequestContext): string | null;
    allowHeaders(context: RequestContext): string;
    allowMethods(context: RequestContext): string;
    allowCredentials: boolean;
    exposeHeaders?: string;
    maxAge?: number;
  };
  trustedProxy: {
    protocols: ('http' | 'https')[];
    hosts: string[] | null;
  };
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\s]/u;
const INVALID_HOST_CHAR_PATTERN = /[\/#?]/;
const DEFAULT_TRUSTED_PROTOCOLS: ('http' | 'https')[] = ['http', 'https'];

const normalizePrefix = (value?: string): string => {
  if (!value) {
    return '/api/auth';
  }

  let prefix = value.trim();
  if (!prefix.startsWith('/')) {
    prefix = `/${prefix}`;
  }
  if (prefix.length > 1 && prefix.endsWith('/')) {
    prefix = prefix.slice(0, -1);
  }
  return prefix;
};

const normalizeValue = (
  value:
    | string
    | string[]
    | ((context: RequestContext) => string | string[] | null | undefined)
    | null
    | undefined,
  fallback: string,
): ((context: RequestContext) => string) => {
  if (typeof value === 'function') {
    return (context: RequestContext) => {
      const result = value(context);
      if (!result) {
        return fallback;
      }
      if (Array.isArray(result)) {
        return result.join(',');
      }
      return result;
    };
  }

  if (Array.isArray(value)) {
    const joined = value.join(',');
    return () => joined;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    return () => trimmed;
  }

  return () => fallback;
};

/**
 * Trim, drop trailing slashes and lowercase. Strips slashes with a loop rather
 * than `/\/+$/`, which backtracks quadratically on an `Origin` header holding
 * many slashes that are not at the end.
 */
const normalizeOriginEntry = (value: string): string => {
  const trimmed = value.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  return trimmed.slice(0, end).toLowerCase();
};

/**
 * Builds the origin resolver. Unlike the other CORS values this never falls
 * back to `*`: anything not explicitly allowed yields `null` (no header).
 */
const normalizeAllowOrigin = (
  value: BetterAuthHttpCorsOptions['allowOrigin'],
  allowCredentials: boolean,
): ((context: RequestContext) => string | null) => {
  if (typeof value === 'function') {
    return (context: RequestContext) => {
      const result = value(context);
      if (!result || typeof result !== 'string') {
        return null;
      }
      const trimmed = result.trim();
      if (!trimmed) {
        return null;
      }
      if (trimmed === '*' && allowCredentials) {
        // Browsers reject `*` with credentials; treat it as "not allowed"
        // rather than silently opening non-credentialed access to everyone.
        return null;
      }
      return trimmed;
    };
  }

  if (Array.isArray(value)) {
    const allowed = new Set(
      value
        .filter((entry): entry is string => typeof entry === 'string')
        .map(normalizeOriginEntry)
        .filter((entry) => entry.length > 0),
    );
    if (allowed.has('*')) {
      throw new Error(
        'BetterAuthHttpModule cors.allowOrigin must list explicit origins; use the string "*" (with allowCredentials: false) to allow any origin.',
      );
    }
    return (context: RequestContext) => {
      const origin = context.request.headers.get('origin');
      if (!origin) {
        return null;
      }
      return allowed.has(normalizeOriginEntry(origin)) ? origin : null;
    };
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    if (trimmed === '*' && allowCredentials) {
      throw new Error(
        'BetterAuthHttpModule CORS misconfiguration: allowOrigin "*" cannot be combined with allowCredentials: true. List explicit origins instead.',
      );
    }
    return () => trimmed;
  }

  return () => null;
};

const normalizeExposeHeaders = (value?: string | string[]): string | undefined => {
  if (!value) {
    return undefined;
  }

  if (Array.isArray(value)) {
    return value.join(',');
  }

  return value;
};

const ensureArray = (value?: string | string[]): string[] => {
  if (!value) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
};

const sanitizeProtocol = (value: string): 'http' | 'https' | undefined => {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'http' || normalized === 'https') {
    return normalized;
  }
  return undefined;
};

const sanitizeHost = (value: string): string | undefined => {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) {
    return undefined;
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed) || INVALID_HOST_CHAR_PATTERN.test(trimmed)) {
    return undefined;
  }

  try {
    const url = new URL(`http://${trimmed}`);
    const host = url.host;
    return host ? host.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};

const normalizeTrustedProxyProtocols = (
  value?: string | string[],
): ('http' | 'https')[] => {
  const normalized = ensureArray(value)
    .map(sanitizeProtocol)
    .filter((protocol): protocol is 'http' | 'https' => Boolean(protocol));
  const unique = Array.from(new Set(normalized));
  return unique.length ? unique : DEFAULT_TRUSTED_PROTOCOLS;
};

const normalizeTrustedProxyHosts = (value?: string | string[]): string[] | null => {
  const normalized = ensureArray(value)
    .map(sanitizeHost)
    .filter((host): host is string => Boolean(host));
  const unique = Array.from(new Set(normalized));
  return unique.length ? unique : null;
};

export const normalizeBetterAuthHttpOptions = (
  options: BetterAuthHttpOptions = {},
): NormalizedBetterAuthHttpOptions => {
  const prefix = normalizePrefix(options.prefix);
  const handleOptions = options.handleOptions ?? true;

  const cors = options.cors ?? {};
  const allowCredentials = cors.allowCredentials ?? true;
  const allowOrigin = normalizeAllowOrigin(cors.allowOrigin, allowCredentials);
  const allowHeaders = normalizeValue(
    cors.allowHeaders ??
      ((context: RequestContext) => context.request.headers.get('access-control-request-headers')),
    '*',
  );
  const allowMethods = normalizeValue(
    cors.allowMethods ??
      ((context: RequestContext) => context.request.headers.get('access-control-request-method')),
    'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD',
  );

  return {
    prefix,
    handleOptions,
    cors: {
      allowOrigin,
      allowHeaders,
      allowMethods,
      allowCredentials,
      exposeHeaders: normalizeExposeHeaders(cors.exposeHeaders),
      maxAge: cors.maxAge,
    },
    trustedProxy: {
      protocols: normalizeTrustedProxyProtocols(options.trustedProxy?.protocols),
      hosts: normalizeTrustedProxyHosts(options.trustedProxy?.hosts),
    },
  };
};
