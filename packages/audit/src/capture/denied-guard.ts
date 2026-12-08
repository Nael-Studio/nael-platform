import type { Token } from '@nl-framework/core';
import {
  isGuardClassToken,
  type CanActivate,
  type GuardDecision,
  type GuardFunction,
  type GuardToken,
  type HttpExecutionContext,
} from '@nl-framework/http';
import type { GraphqlExecutionContext } from '@nl-framework/graphql';
import { AuditService } from '../audit.service';
import { getHandlerAuditMetadata } from '../decorators';
import { AuditOutcome, type AuditActionOptions } from '../interfaces';
import { outcomeOfError } from '../outcome';
import { getBoundAuditService } from './interceptors';
import { sourcesFromContext } from './request-facts';

type AnyExecutionContext = HttpExecutionContext | GraphqlExecutionContext;

const isGraphqlContext = (context: AnyExecutionContext): context is GraphqlExecutionContext =>
  typeof (context as GraphqlExecutionContext).getInfo === 'function';

const resolverFor = (context: AnyExecutionContext) => <T>(token: Token<T>): Promise<T> =>
  isGraphqlContext(context) ? context.resolve(token) : context.getContainer().resolve(token);

const isRefusal = (decision: GuardDecision): boolean =>
  decision === false || (decision instanceof Response && decision.status >= 400);

export interface AuditOnDeniedOptions extends AuditActionOptions {
  /** Reason stored on the event. Defaults to the guard's error message, or "Refused by <GuardName>". */
  reason?: string;
}

/**
 * Wraps a guard so a refusal is recorded as a DENIED audit event. Guards run
 * before interceptors, so this is the only place a refusal is observable.
 * Works for HTTP and GraphQL guards and with `registerHttpGuard`,
 * `registerGraphqlGuard` and `@UseGuards()`. The guard's decision (or error)
 * passes through unchanged; recording never fails the request.
 *
 * ```ts
 * registerGraphqlGuard(withAuditOnDenied(PermissionsGuard));
 * ```
 *
 * Only calls the audit log would record anyway are recorded: GraphQL
 * mutations (or `@Audit()` fields), HTTP methods in `http.methods` (or
 * `@Audit()` handlers), and never `@NoAudit()` handlers.
 */
export const withAuditOnDenied = (guard: GuardToken, options: AuditOnDeniedOptions = {}): GuardFunction => {
  const guardName = (guard as { name?: string }).name || 'guard';

  const wrapped = async (context: AnyExecutionContext): Promise<GuardDecision> => {
    const resolve = resolverFor(context);
    let decision: GuardDecision;
    try {
      if (isGuardClassToken(guard)) {
        const instance = (await resolve(guard as Token<CanActivate>)) as CanActivate;
        decision = await instance.canActivate(context as HttpExecutionContext);
      } else {
        decision = await (guard as GuardFunction)(context as HttpExecutionContext);
      }
    } catch (error) {
      if (outcomeOfError(error) === AuditOutcome.DENIED) {
        await recordDenial(context, resolve, guardName, options, error);
      }
      throw error;
    }

    if (isRefusal(decision)) {
      await recordDenial(context, resolve, guardName, options, undefined, decision);
    }
    return decision;
  };

  Object.defineProperty(wrapped, 'name', { value: `withAuditOnDenied(${guardName})` });
  return wrapped as GuardFunction;
};

const recordDenial = async (
  context: AnyExecutionContext,
  resolve: <T>(token: Token<T>) => Promise<T>,
  guardName: string,
  options: AuditOnDeniedOptions,
  error?: unknown,
  decision?: GuardDecision,
): Promise<void> => {
  try {
    let service: AuditService | null = null;
    try {
      service = await resolve(AuditService);
    } catch {
      service = getBoundAuditService();
    }
    if (!service) {
      return;
    }

    const { reason, ...decorator } = options;
    const refusalReason =
      reason ??
      (error instanceof Error && error.message ? error.message : `Refused by ${guardName}`) +
        (decision instanceof Response ? ` (HTTP ${decision.status})` : '');

    if (isGraphqlContext(context)) {
      const info = context.getInfo();
      if (info.path?.prev) return;
      const meta = getHandlerAuditMetadata(context.getResolverClass(), context.getResolverHandlerName());
      if (meta.skip) return;
      const automatic = service.config.graphql.mutations && info.operation?.operation === 'mutation';
      if (!automatic && !meta.explicit) return;
      const gqlContext = context.getContext();
      await service.capture({
        transport: 'graphql',
        operation: info.fieldName,
        args: context.getArgs() ?? {},
        context: gqlContext,
        decorator: { ...(meta.options ?? {}), ...decorator },
        authSource: gqlContext,
        sources: sourcesFromContext(gqlContext),
        outcome: AuditOutcome.DENIED,
        error: refusalReason,
      });
      return;
    }

    const handlerName = context.getHandlerName();
    const controller = context.getClass();
    const meta = getHandlerAuditMetadata(controller, handlerName);
    if (meta.skip) return;
    const automatic = service.config.http.methods.has(context.getRequest().method.toUpperCase());
    if (!automatic && !meta.explicit) return;
    const requestContext = context.context;
    await service.capture({
      transport: 'http',
      operation: `${controller?.name ?? 'Anonymous'}.${handlerName ?? 'handler'}`,
      args: {
        params: requestContext.params,
        query: Object.fromEntries(requestContext.query?.entries?.() ?? []),
        body: requestContext.body,
      },
      context: requestContext,
      decorator: { ...(meta.options ?? {}), ...decorator },
      authSource: requestContext,
      sources: sourcesFromContext(requestContext),
      outcome: AuditOutcome.DENIED,
      error: refusalReason,
    });
  } catch (failure) {
    console.error('[Audit] failed to record a guard refusal:', (failure as Error)?.message ?? failure);
  }
};
