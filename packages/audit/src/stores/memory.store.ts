import type { AuditEvent, AuditPage, AuditQuery, AuditStore } from '../interfaces';
import {
  compareEventsDesc,
  decodeAuditCursor,
  encodeAuditCursor,
  isAfterCursor,
  matchesAuditQuery,
  normalizeLimit,
  normalizePage,
} from './query';

export interface InMemoryAuditStoreOptions {
  /** Oldest events are dropped beyond this many. Default 10 000. */
  maxEvents?: number;
  /** Clock used for retention filtering (tests). */
  now?: () => Date;
}

const clone = (event: AuditEvent): AuditEvent => structuredClone(event);

/**
 * Process-local store for tests and development. Same query semantics as the
 * Mongo store, including keyset cursors and retention (`expiresAt`).
 */
export class InMemoryAuditStore implements AuditStore {
  private events: AuditEvent[] = [];
  private readonly maxEvents: number;
  private readonly now: () => Date;

  constructor(options: InMemoryAuditStoreOptions = {}) {
    this.maxEvents = options.maxEvents ?? 10_000;
    this.now = options.now ?? (() => new Date());
  }

  async save(event: AuditEvent): Promise<void> {
    this.events.push(clone(event));
    if (this.events.length > this.maxEvents) {
      this.events.sort(compareEventsDesc);
      this.events.length = this.maxEvents;
    }
  }

  async query(query: AuditQuery): Promise<AuditPage> {
    const limit = normalizeLimit(query.limit);
    const now = this.now();
    const matching = this.events.filter((event) => matchesAuditQuery(event, query, now)).sort(compareEventsDesc);

    const page = normalizePage(query.page);
    if (page !== undefined) {
      const total = matching.length;
      const items = matching.slice((page - 1) * limit, page * limit).map(clone);
      return { items, limit, page, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
    }

    const cursor = decodeAuditCursor(query.cursor);
    const remaining = cursor ? matching.filter((event) => isAfterCursor(event, cursor)) : matching;
    const items = remaining.slice(0, limit).map(clone);
    const last = items[items.length - 1];
    const nextCursor =
      remaining.length > limit && last ? encodeAuditCursor({ occurredAt: last.occurredAt, id: last.id }) : undefined;
    return { items, limit, nextCursor };
  }

  async findById(id: string): Promise<AuditEvent | null> {
    const found = this.events.find((event) => event.id === id);
    return found ? clone(found) : null;
  }

  /** Every stored event, newest first (tests). */
  all(): AuditEvent[] {
    return [...this.events].sort(compareEventsDesc).map(clone);
  }

  clear(): void {
    this.events = [];
  }
}
