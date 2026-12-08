import { randomUUID } from 'node:crypto';
import { RequestContext } from '@nl-framework/core';
import { getAuthPrincipal } from '@nl-framework/auth';
import { getClientAddress } from '@nl-framework/http';
import { AUDIT_CORRELATION_CONTEXT_FIELD, AUDIT_CORRELATION_KEY } from '../constants';
import type { AuditActor, AuditPrincipal } from '../interfaces';

type HeaderBag = Headers | Record<string, string | string[] | undefined> | undefined;

/** The pieces of a transport context the audit capture reads. */
export interface RequestSources {
  /** Fetch `Request`, when the transport has one (HTTP, GraphQL mounted on the HTTP router). */
  request?: Request;
  headers?: HeaderBag;
  /** Object to park the correlation id on so every capture in the request shares it. */
  carrier?: object;
}

export interface RequestFactOptions {
  trustProxy?: boolean | number;
  trustRequestId?: boolean;
}

const readHeader = (headers: HeaderBag, name: string): string | undefined => {
  if (!headers) {
    return undefined;
  }
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const bag = headers as Record<string, string | string[] | undefined>;
  const value = bag[name] ?? bag[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return typeof value === 'string' ? value : undefined;
};

/** Pulls request/headers/carrier out of an HTTP `RequestContext` or a GraphQL context object. */
export const sourcesFromContext = (context: unknown): RequestSources => {
  if (!context || typeof context !== 'object') {
    return {};
  }
  const ctx = context as {
    request?: unknown;
    headers?: unknown;
    req?: { headers?: unknown };
  };
  const request = ctx.request instanceof Request ? ctx.request : undefined;
  const headers = (request?.headers ?? ctx.headers ?? ctx.req?.headers) as HeaderBag;
  return { request, headers, carrier: context as object };
};

/** Socket address first; `X-Forwarded-For` only when `trustProxy` says so. */
export const resolveClientIp = (sources: RequestSources, options: RequestFactOptions = {}): string | undefined => {
  const socket = sources.request ? getClientAddress(sources.request) : undefined;
  const { trustProxy } = options;
  if (!trustProxy) {
    return socket;
  }
  const forwarded = readHeader(sources.headers, 'x-forwarded-for');
  if (!forwarded) {
    return readHeader(sources.headers, 'x-real-ip')?.trim() || socket;
  }
  const hops = forwarded
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!hops.length) {
    return socket;
  }
  // `true` means one trusted proxy. The left-most entry is whatever the client
  // sent, so it is never trusted; with `n` trusted hops take the address the
  // outermost trusted proxy saw.
  const trustedHops = trustProxy === true ? 1 : Math.max(1, Math.floor(trustProxy));
  const index = Math.max(0, hops.length - trustedHops);
  return hops[index];
};

export const resolveUserAgent = (sources: RequestSources): string | undefined => {
  const value = readHeader(sources.headers, 'user-agent');
  return value ? value.slice(0, 512) : undefined;
};

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * One correlation id per request, shared by every event recorded for it (a
 * GraphQL request running three mutations, or a denial and the calls around
 * it). Parked on the transport context and on the ambient request context.
 * An inbound `x-request-id` is used only when `trustRequestId` is set, and only
 * when it is a short, safe token.
 */
export const resolveCorrelationId = (sources: RequestSources, options: RequestFactOptions = {}): string => {
  const carrier = sources.carrier as Record<PropertyKey, unknown> | undefined;
  const existing = carrier?.[AUDIT_CORRELATION_KEY];
  if (typeof existing === 'string') {
    return existing;
  }

  const ambient = RequestContext.current();
  let id = typeof ambient?.[AUDIT_CORRELATION_CONTEXT_FIELD] === 'string'
    ? (ambient[AUDIT_CORRELATION_CONTEXT_FIELD] as string)
    : undefined;

  if (!id) {
    const trustInbound = options.trustRequestId ?? Boolean(options.trustProxy);
    const inbound = trustInbound ? readHeader(sources.headers, 'x-request-id')?.trim() : undefined;
    id = inbound && SAFE_REQUEST_ID.test(inbound) ? inbound : randomUUID();
    RequestContext.set(AUDIT_CORRELATION_CONTEXT_FIELD, id);
  }

  if (carrier) {
    try {
      Object.defineProperty(carrier, AUDIT_CORRELATION_KEY, {
        value: id,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      // Frozen context: the ambient copy still shares it.
    }
  }
  return id;
};

/**
 * The correlation id audit events of the current request carry. Pass the
 * GraphQL context, an HTTP `RequestContext`, or an execution context; with no
 * argument the ambient request context is used.
 */
export const getAuditCorrelationId = (source?: unknown, options: RequestFactOptions = {}): string => {
  const unwrapped = unwrapExecutionContext(source);
  return resolveCorrelationId(sourcesFromContext(unwrapped), options);
};

/** HTTP / GraphQL execution contexts → the underlying transport context. */
export const unwrapExecutionContext = (source: unknown): unknown => {
  if (!source || typeof source !== 'object') {
    return source;
  }
  const candidate = source as { getContext?: () => unknown; context?: unknown; getRequest?: unknown };
  if (typeof candidate.getContext === 'function') {
    return candidate.getContext();
  }
  if (typeof candidate.getRequest === 'function' && candidate.context && typeof candidate.context === 'object') {
    return candidate.context;
  }
  return source;
};

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : typeof value === 'number' ? String(value) : undefined;

export const defaultMapActor = (principal: AuditPrincipal): Partial<AuditActor> | null => {
  const user = principal.user;
  const id = asString(user?.id);
  if (!id) {
    return null;
  }
  return {
    kind: 'user',
    id,
    email: asString(user?.email),
    name: asString(user?.name) ?? asString((user as Record<string, unknown> | undefined)?.displayName),
  };
};

/**
 * The caller, as the auth guards and middleware recorded it — through
 * `getAuthPrincipal`, never a caller-settable `context.user`. Anonymous when
 * nobody is signed in.
 */
export const resolveActor = (
  source: unknown,
  mapActor: (principal: AuditPrincipal) => Partial<AuditActor> | null = defaultMapActor,
): AuditActor => {
  const principal = getAuthPrincipal(source) as AuditPrincipal | null;
  if (!principal) {
    return { kind: 'anonymous' };
  }
  const mapped = mapActor(principal);
  if (!mapped) {
    return { kind: 'anonymous' };
  }
  return { ...mapped, kind: mapped.kind ?? (mapped.id ? 'user' : 'anonymous') } as AuditActor;
};
