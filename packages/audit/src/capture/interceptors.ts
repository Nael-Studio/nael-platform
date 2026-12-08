import type { CallHandler, HttpExecutionContext, InterceptorFunction } from '@nl-framework/http';
import type { GraphqlExecutionContext, GraphqlInterceptorFunction } from '@nl-framework/graphql';
import type { AuditService } from '../audit.service';
import { getHandlerAuditMetadata } from '../decorators';
import { AuditOutcome } from '../interfaces';
import { outcomeOfError, outcomeOfResponse } from '../outcome';
import { sourcesFromContext } from './request-facts';

const CUSTOM_ROUTE_PREFIX = '__custom_route_';

const elapsed = (startedAt: number): number => Math.round((performance.now() - startedAt) * 100) / 100;

/**
 * Global GraphQL capture for one `AuditService`. Records top-level mutation
 * fields (when `graphql.mutations` is on) and any `@Audit()`-decorated field;
 * `@NoAudit()` opts out. Nested field resolvers are never events of their own.
 *
 * Guards run before interceptors, so a guard refusal never reaches this
 * interceptor — wrap the guard with `withAuditOnDenied()` to record it. A
 * 401/403-shaped error thrown by the resolver itself is recorded as DENIED.
 */
export const createAuditGraphqlInterceptor = (service: AuditService): GraphqlInterceptorFunction =>
  async (context: GraphqlExecutionContext, next: CallHandler) => {
    const info = context.getInfo?.();
    if (!info || info.path?.prev) {
      return next.handle();
    }

    const meta = getHandlerAuditMetadata(context.getResolverClass?.(), context.getResolverHandlerName?.());
    if (meta.skip) {
      return next.handle();
    }
    const config = service.config.graphql;
    const automatic = config.enabled && config.mutations && info.operation?.operation === 'mutation';
    if (!automatic && !meta.explicit) {
      return next.handle();
    }

    const gqlContext = context.getContext?.();
    const args = (context.getArgs?.() ?? {}) as Record<string, unknown>;
    const startedAt = performance.now();
    const base = {
      transport: 'graphql' as const,
      operation: info.fieldName,
      args,
      context: gqlContext,
      decorator: meta.options,
      authSource: gqlContext,
      sources: sourcesFromContext(gqlContext),
    };

    let result: unknown;
    try {
      result = await next.handle();
    } catch (error) {
      await service.capture({ ...base, error, outcome: outcomeOfError(error), durationMs: elapsed(startedAt) });
      throw error;
    }
    await service.capture({ ...base, result, outcome: AuditOutcome.SUCCESS, durationMs: elapsed(startedAt) });
    return result;
  };

/**
 * Global HTTP capture for one `AuditService`. Records handlers whose method is
 * in `http.methods` (default POST/PUT/PATCH/DELETE) plus any `@Audit()`-decorated
 * handler; `@NoAudit()` opts out. A returned `Response` with 401/403 is DENIED,
 * any other 4xx/5xx is FAILURE.
 */
export const createAuditHttpInterceptor = (service: AuditService): InterceptorFunction =>
  async (context: HttpExecutionContext, next: CallHandler) => {
    const handlerName = context.getHandlerName();
    const config = service.config.http;
    if (!config.includeCustomRoutes && handlerName?.startsWith(CUSTOM_ROUTE_PREFIX)) {
      return next.handle();
    }

    const controller = context.getClass();
    const meta = getHandlerAuditMetadata(controller, handlerName);
    if (meta.skip) {
      return next.handle();
    }
    const request = context.getRequest();
    const automatic = config.enabled && config.methods.has(request.method.toUpperCase());
    if (!automatic && !meta.explicit) {
      return next.handle();
    }

    const requestContext = context.context;
    const args: Record<string, unknown> = {
      params: requestContext.params,
      query: Object.fromEntries(requestContext.query?.entries?.() ?? []),
      body: requestContext.body,
    };
    const startedAt = performance.now();
    const base = {
      transport: 'http' as const,
      operation: `${controller?.name ?? 'Anonymous'}.${handlerName ?? 'handler'}`,
      args,
      context: requestContext,
      decorator: meta.options,
      authSource: requestContext,
      sources: sourcesFromContext(requestContext),
    };

    let result: unknown;
    try {
      result = await next.handle();
    } catch (error) {
      await service.capture({ ...base, error, outcome: outcomeOfError(error), durationMs: elapsed(startedAt) });
      throw error;
    }
    const outcome = result instanceof Response ? outcomeOfResponse(result) : AuditOutcome.SUCCESS;
    await service.capture({
      ...base,
      result: result instanceof Response ? undefined : result,
      outcome,
      ...(result instanceof Response && outcome !== AuditOutcome.SUCCESS ? { error: `HTTP ${result.status}` } : {}),
      durationMs: elapsed(startedAt),
    });
    return result;
  };

/**
 * The service the process-wide dispatchers below forward to. Set by
 * `AuditModule` at boot and cleared on shutdown, so the interceptors can be
 * registered as plain functions (the GraphQL schema builder and the HTTP
 * router read the global registries per call).
 */
let activeService: AuditService | null = null;
let graphqlDelegate: GraphqlInterceptorFunction | null = null;
let httpDelegate: InterceptorFunction | null = null;

export const bindAuditService = (service: AuditService | null): void => {
  activeService = service;
  graphqlDelegate = service ? createAuditGraphqlInterceptor(service) : null;
  httpDelegate = service ? createAuditHttpInterceptor(service) : null;
};

export const getBoundAuditService = (): AuditService | null => activeService;

/** Registered with `registerGraphqlInterceptor` when `graphql` capture is on. */
export const auditGraphqlInterceptor: GraphqlInterceptorFunction = (context, next) =>
  graphqlDelegate ? graphqlDelegate(context, next) : next.handle();

/** Registered with `registerHttpInterceptor` when `http` capture is on. */
export const auditHttpInterceptor: InterceptorFunction = (context, next) =>
  httpDelegate ? httpDelegate(context, next) : next.handle();
