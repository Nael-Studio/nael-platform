import { randomUUID } from 'node:crypto';
import { Inject, Injectable, RequestContext } from '@nl-framework/core';
import { LoggerFactory, type Logger } from '@nl-framework/logger';
import { AUDIT_CORRELATION_CONTEXT_FIELD, AUDIT_OPTIONS, AUDIT_STORE } from './constants';
import {
  AuditOutcome,
  type AuditActionOptions,
  type AuditActor,
  type AuditCaptureContext,
  type AuditEvent,
  type AuditPage,
  type AuditQuery,
  type AuditRecordInput,
  type AuditScope,
  type AuditStore,
  type AuditTarget,
} from './interfaces';
import type { NormalizedAuditOptions } from './options';
import { redact, redactPayload } from './redaction';
import type { ResolvedAuditAction } from './catalog';
import { capReason } from './outcome';
import {
  resolveActor,
  resolveClientIp,
  resolveCorrelationId,
  resolveUserAgent,
  type RequestSources,
} from './capture/request-facts';

const DAY_MS = 24 * 60 * 60 * 1000;

const newEventId = (): string =>
  typeof Bun !== 'undefined' && typeof Bun.randomUUIDv7 === 'function' ? Bun.randomUUIDv7() : randomUUID();

/** Everything an interceptor or guard wrapper knows about one captured call. */
export interface AuditCaptureRequest extends AuditCaptureContext {
  /** `@Audit()` options found on the handler. */
  decorator?: AuditActionOptions;
  /** Anything `getAuthPrincipal` understands: the execution context or transport context. */
  authSource: unknown;
  sources: RequestSources;
  durationMs?: number;
}

const readPath = (root: unknown, path: string): unknown => {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const lookup = (ctx: AuditCaptureContext, path: string): unknown =>
  path.startsWith('result.') ? readPath(ctx.result, path.slice('result.'.length)) : readPath(ctx.args, path);

const idString = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object' && typeof (value as { toHexString?: unknown }).toHexString === 'function') {
    return String((value as { toHexString: () => string }).toHexString());
  }
  return undefined;
};

const firstOf = (sources: unknown[], keys: string[]): string | undefined => {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      const found = idString((source as Record<string, unknown>)[key]);
      if (found) return found;
    }
  }
  return undefined;
};

/**
 * The audit log. `record()` writes one event and never throws; `query()`
 * reads them back. Automatic capture (interceptors, guard wrapper) goes
 * through `capture()`.
 */
@Injectable()
export class AuditService {
  private readonly logger: Logger | undefined;
  private readonly warnedActions = new Set<string>();

  constructor(
    @Inject(AUDIT_OPTIONS) private readonly options: NormalizedAuditOptions,
    @Inject(AUDIT_STORE) private readonly store: AuditStore,
    @Inject(LoggerFactory) loggerFactory?: LoggerFactory,
  ) {
    this.logger = loggerFactory?.create({ context: 'Audit' });
  }

  /** The normalized module options (read-only). */
  get config(): NormalizedAuditOptions {
    return this.options;
  }

  // ─────────────────────────── write ───────────────────────────

  /**
   * Record one event. The catalog fills in defaults for a known action and the
   * unknown-action policy applies to the rest. Redaction happens here, never
   * at the call site. Resolves to the stored event, or `null` when the event
   * was dropped or could not be written — it never rejects.
   */
  async record(input: AuditRecordInput): Promise<AuditEvent | null> {
    try {
      const resolved = this.options.catalog.resolveAction(input.action);
      if (!resolved.capture) {
        this.warnDropped(input.action, resolved);
        return null;
      }
      return await this.write({
        ...input,
        action: resolved.action,
        category: input.category ?? resolved.category,
        severity: input.severity ?? resolved.severity,
        payloadMode: input.payloadMode ?? resolved.payload,
        summary: input.summary ?? (typeof resolved.summary === 'string' ? resolved.summary : undefined),
      });
    } catch (error) {
      this.reportFailure(input.action, error);
      return null;
    }
  }

  /** Read events back. Store failures propagate here: reads are not on a request's critical path. */
  async query(query: AuditQuery = {}): Promise<AuditPage> {
    return this.store.query(query);
  }

  async findById(id: string): Promise<AuditEvent | null> {
    if (this.store.findById) {
      return this.store.findById(id);
    }
    return null;
  }

  /** The timeline for one target. */
  async findForTarget(targetType: string, targetId: string, query: Omit<AuditQuery, 'targetType' | 'targetId'> = {}) {
    return this.query({ ...query, targetType, targetId });
  }

  /** One actor's trail. */
  async findForActor(actorId: string, query: Omit<AuditQuery, 'actorId'> = {}) {
    return this.query({ ...query, actorId });
  }

  /**
   * Record an automatically captured call (interceptors and `withAuditOnDenied`).
   * Never throws.
   */
  async capture(request: AuditCaptureRequest): Promise<AuditEvent | null> {
    let action = request.operation;
    try {
      const resolved = this.options.catalog.resolveOperation(request.operation, request.decorator);
      action = resolved.action;
      if (!resolved.capture) {
        this.warnDropped(resolved.action, resolved);
        return null;
      }

      const target = this.resolveTarget(resolved, request);
      const scope = this.safeResolve(resolved.scope, request) as AuditScope | undefined;
      const label = resolved.label ?? resolved.action;
      const summary = this.renderSummary(resolved, request, label, target);

      let payloadMode = resolved.payload ?? this.options.defaultPayload;
      // A refusal keeps less of the input: it is evidence about access, not about work.
      if (request.outcome === AuditOutcome.DENIED && payloadMode === 'full') {
        payloadMode = 'summary';
      }

      let input: AuditRecordInput = {
        action: resolved.action,
        summary,
        category: resolved.category,
        severity: resolved.severity,
        outcome: request.outcome,
        reason: this.reasonFor(request),
        actor: resolveActor(request.authSource, this.options.mapActor),
        target,
        scope,
        payload: request.args,
        payloadMode,
        source: request.transport,
        correlationId: resolveCorrelationId(request.sources, this.options),
        clientIp: resolveClientIp(request.sources, this.options),
        userAgent: resolveUserAgent(request.sources),
        durationMs: request.durationMs,
      };

      if (this.options.enrich) {
        try {
          const enriched = await this.options.enrich(input, request);
          if (enriched === false) {
            return null;
          }
          if (enriched && typeof enriched === 'object') {
            input = enriched;
          }
        } catch (error) {
          this.logger?.warn('Audit enrich hook failed; recording the unenriched event', {
            action: input.action,
            error: (error as Error)?.message,
          });
        }
      }

      return await this.write(input);
    } catch (error) {
      this.reportFailure(action, error);
      return null;
    }
  }

  // ─────────────────────────── internals ───────────────────────

  private async write(input: AuditRecordInput): Promise<AuditEvent> {
    const occurredAt = input.occurredAt ?? new Date();
    const event = this.buildEvent(input, occurredAt);

    const save = Promise.resolve().then(() => this.store.save(event));
    if (this.options.awaitWrites) {
      await save;
    } else {
      save.catch((error) => this.reportFailure(event.action, error));
    }
    return event;
  }

  private buildEvent(input: AuditRecordInput, occurredAt: Date): AuditEvent {
    const redaction = this.options.redaction;
    const actor = this.normalizeActor(input.actor);

    let expiresAt: Date | undefined;
    if (input.expiresAt !== undefined) {
      expiresAt = input.expiresAt ?? undefined;
    } else if (this.options.retentionDays !== undefined) {
      expiresAt = new Date(occurredAt.getTime() + this.options.retentionDays * DAY_MS);
    }

    const ambientCorrelation = RequestContext.current()?.[AUDIT_CORRELATION_CONTEXT_FIELD];

    const event: AuditEvent = {
      id: newEventId(),
      action: input.action,
      summary: input.summary ?? input.action,
      category: input.category,
      severity: input.severity,
      outcome: input.outcome ?? AuditOutcome.SUCCESS,
      reason: input.reason ? capReason(input.reason) : undefined,
      actor,
      target: input.target,
      scope: input.scope,
      changes: input.changes?.length
        ? (redact(input.changes, redaction).value as AuditEvent['changes'])
        : undefined,
      payload: redactPayload(input.payload, input.payloadMode ?? this.options.defaultPayload, redaction),
      metadata: input.metadata
        ? (redactPayload(input.metadata, 'full', redaction) as Record<string, unknown> | undefined)
        : undefined,
      source: input.source ?? 'manual',
      correlationId:
        input.correlationId ?? (typeof ambientCorrelation === 'string' ? ambientCorrelation : undefined),
      clientIp: input.clientIp,
      userAgent: input.userAgent,
      durationMs: input.durationMs,
      occurredAt,
      expiresAt,
    };

    for (const key of Object.keys(event) as Array<keyof AuditEvent>) {
      if (event[key] === undefined) {
        delete event[key];
      }
    }
    return event;
  }

  private normalizeActor(actor: Partial<AuditActor> | null | undefined): AuditActor {
    if (!actor) {
      return { kind: 'system' };
    }
    const normalized: AuditActor = { kind: actor.kind ?? (actor.id ? 'user' : 'system') };
    if (actor.id !== undefined) normalized.id = actor.id;
    if (actor.email !== undefined) normalized.email = actor.email;
    if (actor.name !== undefined) normalized.name = actor.name;
    else if (actor.email !== undefined) normalized.name = actor.email;
    if (actor.onBehalfOf) normalized.onBehalfOf = actor.onBehalfOf;
    return normalized;
  }

  private safeResolve<T>(resolver: ((ctx: AuditCaptureContext) => T | undefined) | undefined, ctx: AuditCaptureContext) {
    if (!resolver) {
      return undefined;
    }
    try {
      return resolver(ctx);
    } catch (error) {
      this.logger?.warn('Audit resolver failed', { operation: ctx.operation, error: (error as Error)?.message });
      return undefined;
    }
  }

  private resolveTarget(resolved: ResolvedAuditAction, ctx: AuditCaptureContext): AuditTarget | undefined {
    const spec = resolved.target;
    if (typeof spec === 'function') {
      return this.safeResolve(spec, ctx);
    }

    const type = typeof spec === 'string' ? spec : spec?.type;
    const pick = (value: string | ((c: AuditCaptureContext) => string | undefined) | undefined) =>
      typeof value === 'function' ? this.safeResolve(value, ctx) : value ? idString(lookup(ctx, value)) : undefined;

    const args = ctx.args ?? {};
    const input = (args.input ?? args.body) as Record<string, unknown> | undefined;
    const params = args.params as Record<string, unknown> | undefined;

    const id =
      (typeof spec === 'object' ? pick(spec.id) : undefined) ??
      firstOf([args, params, input], ['id']) ??
      firstOf([ctx.result], ['id', '_id']);
    const name =
      (typeof spec === 'object' ? pick(spec.name) : undefined) ??
      firstOf([input, args], ['name', 'displayName', 'title', 'key']) ??
      firstOf([ctx.result], ['name', 'displayName', 'title']);

    if (!type && !id) {
      return undefined;
    }
    const target: AuditTarget = { type: type ?? 'unknown' };
    if (id) target.id = id;
    if (name) target.name = name.length > 200 ? `${name.slice(0, 200)}…` : name;
    return target;
  }

  /** Written now, not rendered at read time — a renamed label can never rewrite history. */
  private renderSummary(
    resolved: ResolvedAuditAction,
    ctx: AuditCaptureContext,
    label: string,
    target: AuditTarget | undefined,
  ): string {
    if (typeof resolved.summary === 'function') {
      const custom = this.safeResolve(resolved.summary, ctx);
      if (custom) return custom;
    } else if (typeof resolved.summary === 'string') {
      return resolved.summary;
    }
    const base = target?.name ? `${label} — ${target.name}` : label;
    if (ctx.outcome === AuditOutcome.DENIED) return `Refused: ${base}`;
    if (ctx.outcome === AuditOutcome.FAILURE) return `${base} (failed)`;
    return base;
  }

  private reasonFor(ctx: AuditCaptureContext): string | undefined {
    if (ctx.outcome === AuditOutcome.SUCCESS) {
      return undefined;
    }
    if (ctx.error !== undefined && ctx.error !== null) {
      const error = ctx.error;
      const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
      return capReason(message || 'Unknown error');
    }
    if (ctx.result instanceof Response) {
      return `HTTP ${ctx.result.status}`;
    }
    return ctx.outcome === AuditOutcome.DENIED ? 'Refused by a guard' : undefined;
  }

  private warnDropped(action: string, resolved: ResolvedAuditAction): void {
    if (resolved.catalogued || this.warnedActions.has(action)) {
      return;
    }
    this.warnedActions.add(action);
    this.logger?.warn(`Audit action "${action}" is not in the catalog and was not recorded`, { action });
  }

  /** Journalling must never fail the thing being journalled: loud in the log, silent to the caller. */
  private reportFailure(action: string, error: unknown): void {
    try {
      if (this.logger) {
        this.logger.error(`Failed to record audit event "${action}"`, error);
      } else {
        console.error(`[Audit] failed to record "${action}":`, (error as Error)?.message ?? error);
      }
    } catch {
      // A broken logger must not break the request either.
    }
  }
}
