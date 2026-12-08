import type { Token } from '@nl-framework/core';
import type { RedactionOptions } from './redaction';

/** How an audited operation ended. */
export enum AuditOutcome {
  SUCCESS = 'SUCCESS',
  /** The operation was attempted and failed. */
  FAILURE = 'FAILURE',
  /** The operation was refused (401/403, or a guard said no) before it changed anything. */
  DENIED = 'DENIED',
}

/** Who caused the event. */
export type AuditActorKind = 'user' | 'service' | 'system' | 'anonymous';

export interface AuditActor {
  kind: AuditActorKind;
  id?: string;
  email?: string;
  name?: string;
  /**
   * The person a service actor acted for ("applied by the worker, requested by
   * Alice"). Must be resolved server-side, never taken from caller input.
   */
  onBehalfOf?: { id?: string; name?: string };
}

/** The thing the event is about: a repository row, a member, a setting. */
export interface AuditTarget {
  type: string;
  id?: string;
  name?: string;
}

/**
 * The partition the event belongs to — a project, tenant, workspace or
 * organisation. Optional: estate-level events (a role change) have none.
 */
export interface AuditScope {
  type?: string;
  id: string;
  name?: string;
}

export interface AuditChange {
  field: string;
  from?: unknown;
  to?: unknown;
}

/** `full` keeps the redacted input, `summary` keeps top-level scalars only, `none` keeps nothing. */
export type AuditPayloadMode = 'full' | 'summary' | 'none';

/** Where the event was captured. Free-form beyond the built-in values. */
export type AuditSource = 'graphql' | 'http' | 'manual' | (string & {});

/** One stored audit event. Append-only: stores expose no update or delete. */
export interface AuditEvent {
  id: string;
  /** `resource.verb`, e.g. `project-member.add`. */
  action: string;
  /** Human-readable sentence, rendered at write time so history never rewrites itself. */
  summary?: string;
  /** App-defined grouping bucket (e.g. `MEMBERSHIP`). */
  category?: string;
  /** App-defined severity (e.g. `ROUTINE`, `SECURITY`). */
  severity?: string;
  outcome: AuditOutcome;
  /** Failure or denial reason, capped. */
  reason?: string;
  actor: AuditActor;
  target?: AuditTarget;
  scope?: AuditScope;
  changes?: AuditChange[];
  /** The redacted payload, per the payload mode. */
  payload?: unknown;
  /** Extra redacted, app-defined fields. */
  metadata?: Record<string, unknown>;
  source: AuditSource;
  /** Shared by every event recorded for the same inbound request. */
  correlationId?: string;
  clientIp?: string;
  userAgent?: string;
  durationMs?: number;
  occurredAt: Date;
  /** Set from `retention.days`; the Mongo store expires the document through a TTL index. */
  expiresAt?: Date;
}

/** What callers pass to `AuditService.record()`. Everything but `action` is optional. */
export interface AuditRecordInput {
  action: string;
  summary?: string;
  category?: string;
  severity?: string;
  outcome?: AuditOutcome;
  reason?: string;
  actor?: Partial<AuditActor> | null;
  target?: AuditTarget;
  scope?: AuditScope;
  changes?: AuditChange[];
  /** Raw. Redaction happens inside the service, never at the call site. */
  payload?: unknown;
  payloadMode?: AuditPayloadMode;
  metadata?: Record<string, unknown>;
  source?: AuditSource;
  correlationId?: string;
  clientIp?: string;
  userAgent?: string;
  durationMs?: number;
  occurredAt?: Date;
  /** Overrides the retention computed from `retention.days`. `null` keeps the event forever. */
  expiresAt?: Date | null;
}

export interface AuditQuery {
  actorId?: string;
  action?: string | string[];
  /** Matches actions starting with this prefix, e.g. `project-member.`. */
  actionPrefix?: string;
  targetType?: string;
  targetId?: string;
  scopeId?: string;
  scopeType?: string;
  outcome?: AuditOutcome | AuditOutcome[];
  category?: string;
  severity?: string;
  source?: AuditSource;
  correlationId?: string;
  /** Inclusive lower bound on `occurredAt`. */
  from?: Date;
  /** Inclusive upper bound on `occurredAt`. */
  to?: Date;
  /** Page size. Defaults to 50, capped at 500. */
  limit?: number;
  /** Opaque keyset cursor from a previous page's `nextCursor`. */
  cursor?: string;
  /**
   * 1-based page number. When set, offset pagination is used and `total` is
   * returned; `cursor` is ignored.
   */
  page?: number;
}

export interface AuditPage {
  items: AuditEvent[];
  /** Present when more items follow (cursor mode). */
  nextCursor?: string;
  limit: number;
  /** Offset mode only. */
  page?: number;
  /** Offset mode only. */
  total?: number;
  /** Offset mode only. */
  totalPages?: number;
}

/** Persistence for audit events. Implementations must be append-only. */
export interface AuditStore {
  /** Called once at boot (e.g. to ensure indexes). Failures are logged, not thrown. */
  init?(): Promise<void>;
  save(event: AuditEvent): Promise<void>;
  query(query: AuditQuery): Promise<AuditPage>;
  findById?(id: string): Promise<AuditEvent | null>;
}

/** A store built from DI, e.g. the Mongo store from `@nl-framework/audit/mongo`. */
export interface AuditStoreFactory {
  useFactory: (...deps: any[]) => AuditStore | Promise<AuditStore>;
  inject?: Token[];
}

/** Facts available to target/scope/summary resolvers and the `enrich` hook. */
export interface AuditCaptureContext {
  transport: 'graphql' | 'http';
  /** GraphQL field name, or `Controller.handler` for HTTP. */
  operation: string;
  /** GraphQL args, or `{ params, query, body }` for HTTP. */
  args: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
  outcome: AuditOutcome;
  /** The raw transport context (GraphQL context object or HTTP `RequestContext`). */
  context: unknown;
}

export type AuditValueResolver<T> = (ctx: AuditCaptureContext) => T | undefined;

export interface AuditTargetSpec {
  type: string;
  /** Dotted path into `{ args, result }`-merged lookups (e.g. `input.id`, `params.id`), or a resolver. */
  id?: string | AuditValueResolver<string>;
  name?: string | AuditValueResolver<string>;
}

/** Per-handler capture settings (`@Audit()`) and catalog entries share this shape. */
export interface AuditActionOptions {
  /** `resource.verb`. Defaults to the catalog's mapping, then the operation name. */
  action?: string;
  /** Target type string, a spec, or a resolver. */
  target?: string | AuditTargetSpec | AuditValueResolver<AuditTarget>;
  scope?: AuditValueResolver<AuditScope>;
  payload?: AuditPayloadMode;
  /** Static sentence, or a resolver. The default renders `label — target name`. */
  summary?: string | AuditValueResolver<string>;
  /** Short past-tense label used by the default summary ("Added a member"). */
  label?: string;
  category?: string;
  severity?: string;
}

export interface AuditActionDefinition extends AuditActionOptions {
  action: string;
  /**
   * Operations that map to this action when they carry no `@Audit({ action })`:
   * GraphQL field names (`addMember`) or HTTP `Controller.handler` keys.
   */
  operations?: string[];
  /** `false` turns automatic capture off for the mapped operations (autosaves, read-marks). */
  capture?: boolean;
}

/**
 * What to do with an action the catalog does not know.
 * - `allow`: record it as-is (the default).
 * - `default`: record it as `uncatalogued.<name>` with `summary` payload, so the gap shows in the feed.
 * - `refuse`: drop it and log a warning once per action.
 */
export type AuditUnknownActionPolicy = 'allow' | 'default' | 'refuse';

export interface AuditCatalogOptions {
  actions: AuditActionDefinition[];
  unknownActions?: AuditUnknownActionPolicy;
}

export interface AuditGraphqlCaptureOptions {
  /** Record mutations automatically. Default `true`. */
  mutations?: boolean;
  /** Only `@Audit()`-decorated queries are ever recorded; this is not configurable. */
}

export interface AuditHttpCaptureOptions {
  /** Methods captured automatically. Default `POST`, `PUT`, `PATCH`, `DELETE`. */
  methods?: string[];
  /**
   * Also capture routes registered with `registerRouteHandler` (the GraphQL
   * endpoint mounted by the platform is one). Default `false`, so a GraphQL
   * POST is not recorded twice.
   */
  includeCustomRoutes?: boolean;
}

export interface AuditRetentionOptions {
  /** Days to keep an event. Stored as `expiresAt`; the Mongo store expires it through a TTL index. */
  days: number;
}

/** The authenticated session payload as `@nl-framework/auth` exposes it. */
export interface AuditPrincipal {
  user?: Record<string, unknown> & { id?: string; email?: string; name?: string };
  session?: Record<string, unknown>;
}

export interface AuditModuleOptions {
  /** An `AuditStore` instance or a DI factory. Defaults to an in-memory store (with a warning). */
  store?: AuditStore | AuditStoreFactory;
  /** Capture GraphQL mutations through a global interceptor. Off unless set. */
  graphql?: boolean | AuditGraphqlCaptureOptions;
  /** Capture non-GET HTTP handlers through a global interceptor. Off unless set. */
  http?: boolean | AuditHttpCaptureOptions;
  catalog?: AuditCatalogOptions;
  /** Payload mode when neither `@Audit()` nor the catalog says. Default `full` (still redacted). */
  defaultPayload?: AuditPayloadMode;
  redaction?: RedactionOptions;
  /**
   * Honour `X-Forwarded-For` for the client address. `true` trusts one proxy
   * (the right-most entry, which that proxy appended); a number `n` trusts `n`
   * proxy hops and takes the entry `n` positions from the right. The left-most
   * entry is client-supplied and is never taken unless `n` covers the whole
   * chain. Unset: only the socket address is used.
   */
  trustProxy?: boolean | number;
  /**
   * Accept an inbound `x-request-id` as the correlation id. Default `false`:
   * turn it on only when a proxy you control sets or overwrites the header.
   */
  trustRequestId?: boolean;
  retention?: AuditRetentionOptions;
  /**
   * Map the authenticated principal (from `getAuthPrincipal`) to an actor.
   * The default reads `user.id`, `user.email` and `user.name`.
   */
  mapActor?: (principal: AuditPrincipal) => Partial<AuditActor> | null;
  /**
   * Last word on an automatically captured event: add scope, rename, or return
   * `false` to drop it. Failures are logged and the unenriched event is kept.
   */
  enrich?: (
    input: AuditRecordInput,
    ctx: AuditCaptureContext,
  ) => AuditRecordInput | false | void | Promise<AuditRecordInput | false | void>;
  /**
   * Await the write before the response is sent (default `true`): an audit
   * trail that races the request it describes is not one. Either way, a
   * failed write is logged and never fails the request.
   */
  awaitWrites?: boolean;
}

export interface AuditModuleAsyncOptions {
  imports?: import('@nl-framework/core').ClassType[];
  useFactory: (...args: any[]) => AuditModuleOptions | Promise<AuditModuleOptions>;
  inject?: Token[];
}
