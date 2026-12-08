import { DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT } from '../constants';
import type { AuditEvent, AuditQuery } from '../interfaces';

/** Position of the last item of a page: newest-first by `occurredAt`, then `id`. */
export interface AuditCursor {
  occurredAt: Date;
  id: string;
}

export const encodeAuditCursor = (cursor: AuditCursor): string =>
  Buffer.from(JSON.stringify([cursor.occurredAt.getTime(), cursor.id]), 'utf8').toString('base64url');

/** Decodes a cursor; `undefined` when it is malformed (treated as the first page). */
export const decodeAuditCursor = (cursor: string | undefined): AuditCursor | undefined => {
  if (!cursor) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'number' &&
      Number.isFinite(parsed[0]) &&
      typeof parsed[1] === 'string'
    ) {
      return { occurredAt: new Date(parsed[0]), id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return undefined;
};

export const normalizeLimit = (limit: number | undefined): number => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_QUERY_LIMIT;
  }
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.floor(limit)));
};

export const normalizePage = (page: number | undefined): number | undefined =>
  page === undefined || !Number.isFinite(page) ? undefined : Math.max(1, Math.floor(page));

const asArray = <T>(value: T | T[] | undefined): T[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value : [value];

/** Newest first; ties broken by id descending so pages are stable. */
export const compareEventsDesc = (a: AuditEvent, b: AuditEvent): number => {
  const delta = b.occurredAt.getTime() - a.occurredAt.getTime();
  if (delta !== 0) {
    return delta;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/** In-process predicate equivalent of the Mongo filter. Used by the in-memory store. */
export const matchesAuditQuery = (event: AuditEvent, query: AuditQuery, now: Date = new Date()): boolean => {
  if (event.expiresAt && event.expiresAt.getTime() <= now.getTime()) return false;
  if (query.actorId !== undefined && event.actor.id !== query.actorId) return false;
  const actions = asArray(query.action);
  if (actions && !actions.includes(event.action)) return false;
  if (query.actionPrefix && !event.action.startsWith(query.actionPrefix)) return false;
  if (query.targetType !== undefined && event.target?.type !== query.targetType) return false;
  if (query.targetId !== undefined && event.target?.id !== query.targetId) return false;
  if (query.scopeId !== undefined && event.scope?.id !== query.scopeId) return false;
  if (query.scopeType !== undefined && event.scope?.type !== query.scopeType) return false;
  const outcomes = asArray(query.outcome);
  if (outcomes && !outcomes.includes(event.outcome)) return false;
  if (query.category !== undefined && event.category !== query.category) return false;
  if (query.severity !== undefined && event.severity !== query.severity) return false;
  if (query.source !== undefined && event.source !== query.source) return false;
  if (query.correlationId !== undefined && event.correlationId !== query.correlationId) return false;
  if (query.from && event.occurredAt.getTime() < query.from.getTime()) return false;
  if (query.to && event.occurredAt.getTime() > query.to.getTime()) return false;
  return true;
};

/** True when `event` sorts strictly after `cursor` (i.e. belongs on a later page). */
export const isAfterCursor = (event: AuditEvent, cursor: AuditCursor): boolean => {
  const t = event.occurredAt.getTime();
  const c = cursor.occurredAt.getTime();
  return t < c || (t === c && event.id < cursor.id);
};
