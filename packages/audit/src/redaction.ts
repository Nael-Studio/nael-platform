/**
 * Redaction for anything about to be persisted or displayed.
 *
 * Standalone and dependency-free so other packages (devtools, logging) can
 * reuse it. Layers, in order:
 *   1. a recursive key deny-list (substring and exact-key matches);
 *   2. credential-shaped value detection, whatever the key is called;
 *   3. structural caps — depth, array length, string length;
 *   4. a total byte cap on the serialized result.
 *
 * Anything dropped by a cap is flagged (`truncated`), because a fragment that
 * reads as the whole input is the one thing an audit record must never be.
 */

/**
 * Key substrings redacted by default, matched case-insensitively. The
 * framework devtools list plus the credential names seen in real audit logs.
 * Deliberately excludes the devtools catch-alls `key`, `pass` and `cert` as
 * substrings — in an audit payload `projectKey` or `passengerCount` is
 * evidence, not a secret — and matches those as exact keys instead.
 */
export const DEFAULT_REDACT_KEYS: readonly string[] = [
  'password',
  'passwd',
  'passphrase',
  'pwd',
  'secret',
  'token',
  'authorization',
  'apikey',
  'api_key',
  'api-key',
  'accesskey',
  'access_key',
  'privatekey',
  'private_key',
  'signingkey',
  'signing_key',
  'enrollmentkey',
  'credential',
  'connectionstring',
  'connection_string',
  'dsn',
  'cookie',
  'salt',
  'jwt',
  'certificate',
  'otp',
  'mfacode',
];

/** Keys redacted only on an exact (case-insensitive) match. */
export const DEFAULT_REDACT_EXACT_KEYS: readonly string[] = ['pat', 'pass', 'key', 'cert', 'pin', 'cvv', 'ssn'];

export const REDACTED = '[redacted]';

export const DEFAULT_MAX_DEPTH = 6;
export const DEFAULT_MAX_ARRAY_LENGTH = 25;
export const DEFAULT_MAX_STRING_LENGTH = 512;
export const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024;

export interface RedactionOptions {
  /** Replace the default substring deny-list entirely. */
  keys?: readonly string[];
  /** Added to the substring deny-list (default or replaced). */
  extraKeys?: readonly string[];
  /** Replace the default exact-match key list. */
  exactKeys?: readonly string[];
  /** Detect credential-shaped string values regardless of key. Default `true`. */
  detectCredentials?: boolean;
  maxDepth?: number;
  maxArrayLength?: number;
  maxStringLength?: number;
  /** Cap on the serialized payload. Over it, the payload falls back to a summary, then to a note. */
  maxBytes?: number;
  replacement?: string;
}

export interface RedactionResult {
  value: unknown;
  /** Something was shortened or dropped by a cap. */
  truncated: boolean;
  /** Number of values replaced because of their key or shape. */
  redactedCount: number;
}

export interface ResolvedRedactionOptions {
  substrings: string[];
  exact: Set<string>;
  detectCredentials: boolean;
  maxDepth: number;
  maxArrayLength: number;
  maxStringLength: number;
  maxBytes: number;
  replacement: string;
}

const normalizeKey = (key: string): string => key.toLowerCase();

export const resolveRedactionOptions = (options: RedactionOptions = {}): ResolvedRedactionOptions => ({
  substrings: [...(options.keys ?? DEFAULT_REDACT_KEYS), ...(options.extraKeys ?? [])].map(normalizeKey),
  exact: new Set((options.exactKeys ?? DEFAULT_REDACT_EXACT_KEYS).map(normalizeKey)),
  detectCredentials: options.detectCredentials ?? true,
  maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
  maxArrayLength: options.maxArrayLength ?? DEFAULT_MAX_ARRAY_LENGTH,
  maxStringLength: options.maxStringLength ?? DEFAULT_MAX_STRING_LENGTH,
  maxBytes: options.maxBytes ?? DEFAULT_MAX_PAYLOAD_BYTES,
  replacement: options.replacement ?? REDACTED,
});

/** Raw options, or options already resolved by {@link resolveRedactionOptions} (cheaper in hot paths). */
export type RedactionInput = RedactionOptions | ResolvedRedactionOptions;

const isResolved = (options: RedactionInput): options is ResolvedRedactionOptions =>
  Array.isArray((options as ResolvedRedactionOptions).substrings);

const resolve = (options?: RedactionInput): ResolvedRedactionOptions =>
  options && isResolved(options) ? options : resolveRedactionOptions(options as RedactionOptions | undefined);

/** True when `key` names something that must not be stored. */
export const isSensitiveKey = (key: string, options?: RedactionInput): boolean => {
  const resolved = resolve(options);
  const normalized = normalizeKey(key);
  if (resolved.exact.has(normalized)) {
    return true;
  }
  return resolved.substrings.some((fragment) => normalized.includes(fragment));
};

const CREDENTIAL_PATTERNS: RegExp[] = [
  // Authorization header values.
  /^(bearer|basic|token)\s+\S+/i,
  // JWT: three base64url segments, the first a JSON header.
  /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/,
  // PEM blocks.
  /-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----/,
  // Well-known vendor prefixes.
  /^(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^xox[abposr]-[A-Za-z0-9-]{10,}$/,
  /^sk-[A-Za-z0-9_-]{20,}$/,
  /^(AKIA|ASIA)[A-Z0-9]{16}$/,
  // Long opaque tokens (Azure DevOps PATs, SonarCloud tokens, API keys).
  /^[A-Za-z0-9_-]{40,}$/,
];

/** `scheme://user:pass@host` — credentials embedded in a URI. */
const URI_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\s@]*@)/i;

/** True when a string value looks like a credential, whatever its key is called. */
export const looksLikeCredential = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length < 16) {
    return false;
  }
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(trimmed));
};

/** Masks the userinfo part of a URI (`mongodb://admin:pw@db` → `mongodb://[redacted]@db`). */
export const maskUriCredentials = (value: string, replacement = REDACTED): string =>
  value.replace(URI_USERINFO, `$1${replacement}@`);

interface WalkState {
  truncated: boolean;
  redactedCount: number;
  seen: WeakSet<object>;
}

const isBinary = (value: unknown): value is ArrayBufferView | ArrayBuffer =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

const walk = (value: unknown, depth: number, opts: ResolvedRedactionOptions, state: WalkState): unknown => {
  if (value === null || value === undefined) {
    return value;
  }

  switch (typeof value) {
    case 'string': {
      if (opts.detectCredentials && looksLikeCredential(value)) {
        state.redactedCount += 1;
        return opts.replacement;
      }
      const masked = maskUriCredentials(value, opts.replacement);
      if (masked !== value) {
        state.redactedCount += 1;
      }
      if (masked.length > opts.maxStringLength) {
        state.truncated = true;
        return `${masked.slice(0, opts.maxStringLength)}… (${masked.length} chars)`;
      }
      return masked;
    }
    case 'number':
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'function':
    case 'symbol':
      return undefined;
    default:
      break;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (isBinary(value)) {
    state.truncated = true;
    return `[binary ${value.byteLength} bytes]`;
  }
  if (value instanceof Error) {
    return { name: value.name, message: walk(value.message, depth + 1, opts, state) };
  }
  // ObjectId and similar: anything that renders itself as a hex string.
  const hex = (value as { toHexString?: unknown }).toHexString;
  if (typeof hex === 'function') {
    return String(hex.call(value));
  }

  const object = value as object;
  if (state.seen.has(object)) {
    return '[circular]';
  }
  if (depth >= opts.maxDepth) {
    state.truncated = true;
    return '[depth limit]';
  }

  state.seen.add(object);
  try {
    if (Array.isArray(object) || object instanceof Set) {
      const items = Array.from(object as Iterable<unknown>);
      const head = items.slice(0, opts.maxArrayLength).map((item) => walk(item, depth + 1, opts, state));
      if (items.length > opts.maxArrayLength) {
        state.truncated = true;
        head.push(`… ${items.length - opts.maxArrayLength} more`);
      }
      return head;
    }

    const entries: Array<[string, unknown]> =
      object instanceof Map
        ? Array.from(object.entries()).map(([key, inner]) => [String(key), inner])
        : Object.entries(object as Record<string, unknown>);

    const out: Record<string, unknown> = {};
    for (const [key, inner] of entries) {
      if (isSensitiveKey(key, opts) && inner !== undefined && inner !== null) {
        state.redactedCount += 1;
        out[key] = opts.replacement;
        continue;
      }
      const cleaned = walk(inner, depth + 1, opts, state);
      if (cleaned !== undefined) {
        out[key] = cleaned;
      }
    }
    return out;
  } finally {
    state.seen.delete(object);
  }
};

/**
 * Recursively redact `value`: sensitive keys, credential-shaped strings,
 * depth/array/string caps. Does not apply the byte cap — see {@link redactPayload}.
 */
export const redact = (value: unknown, options?: RedactionInput): RedactionResult => {
  const opts = resolve(options);
  const state: WalkState = { truncated: false, redactedCount: 0, seen: new WeakSet() };
  const cleaned = walk(value, 0, opts, state);
  return { value: cleaned, truncated: state.truncated, redactedCount: state.redactedCount };
};

/** Top-level scalars only — the identifiers, none of the body. Containers become counts. */
export const summarizePayload = (value: unknown, options?: RedactionInput): unknown => {
  const opts = resolve(options);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Date) {
    return redact(value, opts).value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (inner === undefined) {
      continue;
    }
    if (isSensitiveKey(key, opts) && inner !== null) {
      out[key] = opts.replacement;
    } else if (inner === null || ['string', 'number', 'boolean', 'bigint'].includes(typeof inner) || inner instanceof Date) {
      out[key] = redact(inner, opts).value;
    } else if (Array.isArray(inner)) {
      out[key] = `[${inner.length} item${inner.length === 1 ? '' : 's'}]`;
    } else if (typeof inner === 'object') {
      out[key] = '[object]';
    }
  }
  return out;
};

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

const withTruncationFlag = (value: unknown): unknown =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as object), _truncated: true }
    : { value, _truncated: true };

/**
 * Redact then cap, for storage. `none` (or an absent value) yields `undefined`.
 * Over the byte cap the payload is replaced by its summary, then by a note —
 * half a JSON document is worse than an honest one.
 */
export const redactPayload = (
  value: unknown,
  mode: 'full' | 'summary' | 'none' = 'full',
  options?: RedactionInput,
): unknown => {
  if (mode === 'none' || value === undefined || value === null) {
    return undefined;
  }
  const opts = resolve(options);

  let cleaned: unknown;
  let truncated = false;
  if (mode === 'summary') {
    cleaned = summarizePayload(value, opts);
  } else {
    const result = redact(value, opts);
    cleaned = result.value;
    truncated = result.truncated;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(cleaned) ?? '';
  } catch {
    return { note: '[payload could not be serialized]', _truncated: true };
  }

  if (byteLength(serialized) <= opts.maxBytes) {
    return truncated ? withTruncationFlag(cleaned) : cleaned;
  }

  const shrunk = summarizePayload(value, opts);
  if (byteLength(JSON.stringify(shrunk) ?? '') <= opts.maxBytes) {
    return withTruncationFlag(shrunk);
  }
  return { note: '[payload too large to record]', _truncated: true };
};

/** A redactor bound to one set of options, resolved once. */
export interface Redactor {
  redact(value: unknown): RedactionResult;
  payload(value: unknown, mode?: 'full' | 'summary' | 'none'): unknown;
  isSensitiveKey(key: string): boolean;
}

export const createRedactor = (options: RedactionOptions = {}): Redactor => {
  const resolved = resolveRedactionOptions(options);
  return {
    redact: (value) => redact(value, resolved),
    payload: (value, mode = 'full') => redactPayload(value, mode, resolved),
    isSensitiveKey: (key) => isSensitiveKey(key, resolved),
  };
};
