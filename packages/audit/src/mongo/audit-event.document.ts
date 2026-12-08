import { Document, Index } from '@nl-framework/orm';
import { DEFAULT_COLLECTION } from '../constants';
import type {
  AuditActor,
  AuditChange,
  AuditOutcome,
  AuditScope,
  AuditSource,
  AuditTarget,
} from '../interfaces';

/**
 * The stored shape of an audit event. `_id` is the event id (a time-ordered
 * UUIDv7 string). No timestamps or soft delete: the log is append-only, and
 * `occurredAt` is the only clock that matters.
 *
 * Indexes are declared here so `OrmModule` (`autoIndex`) or
 * `MongoConnection.ensureIndexes()` create them; `MongoAuditStore.init()` also
 * ensures them on its own collection. Every index leads with the filter field
 * and ends with `occurredAt` so each feed query is served by one index.
 */
@Document({ collection: DEFAULT_COLLECTION, timestamps: false, softDelete: false })
@Index({ occurredAt: -1, _id: -1 }, { name: 'audit_events_recent' })
@Index({ 'actor.id': 1, occurredAt: -1 }, { name: 'audit_events_actor' })
@Index({ 'target.type': 1, 'target.id': 1, occurredAt: -1 }, { name: 'audit_events_target' })
@Index({ 'scope.id': 1, occurredAt: -1 }, { name: 'audit_events_scope' })
@Index({ action: 1, occurredAt: -1 }, { name: 'audit_events_action' })
@Index({ correlationId: 1 }, { name: 'audit_events_correlation', sparse: true })
// Retention: each document carries its own `expiresAt` (set from
// `retention.days`); MongoDB's TTL monitor removes it once that time passes.
// Documents without `expiresAt` are kept forever.
@Index({ expiresAt: 1 }, { name: 'audit_events_ttl', expireAfterSeconds: 0 })
export class AuditEventDocument {
  _id!: string;
  action!: string;
  summary?: string;
  category?: string;
  severity?: string;
  outcome!: AuditOutcome;
  reason?: string;
  actor!: AuditActor;
  target?: AuditTarget;
  scope?: AuditScope;
  changes?: AuditChange[];
  payload?: unknown;
  metadata?: Record<string, unknown>;
  source!: AuditSource;
  correlationId?: string;
  clientIp?: string;
  userAgent?: string;
  durationMs?: number;
  occurredAt!: Date;
  expiresAt?: Date;
}
