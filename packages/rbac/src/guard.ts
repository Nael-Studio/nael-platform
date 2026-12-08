import { Injectable } from '@nl-framework/core';
import {
  registerHttpGuard,
  type CanActivate,
  type GuardDecision,
  type HttpExecutionContext,
} from '@nl-framework/http';
import { registerGraphqlGuard, type GraphqlExecutionContext } from '@nl-framework/graphql';
import { getAuthUser } from '@nl-framework/auth';
import { GraphQLError } from 'graphql';
import { readPermissionRequirement, type PermissionRequirement } from './metadata';
import { RbacService } from './rbac.service';
import { resolveScopeFromArgs, resolveScopeFromHttp } from './scope';
import type { RbacScope } from './interfaces';

type AuthUser = { id?: unknown; email?: unknown; emailVerified?: unknown };

const isHttpContext = (context: unknown): context is HttpExecutionContext =>
  Boolean(context) && typeof (context as HttpExecutionContext).getRequest === 'function';

const isGraphqlContext = (context: unknown): context is GraphqlExecutionContext =>
  Boolean(context) && typeof (context as GraphqlExecutionContext).getContext === 'function';

const jsonResponse = (status: number, error: string, message: string): Response =>
  new Response(JSON.stringify({ statusCode: status, error, message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const readSubject = (source: unknown): { id: string; email: string | null; emailVerified: boolean | null } | null => {
  const user = getAuthUser<AuthUser>(source);
  if (!user || typeof user.id !== 'string' || !user.id) {
    return null;
  }
  return {
    id: user.id,
    email: typeof user.email === 'string' ? user.email : null,
    emailVerified: typeof user.emailVerified === 'boolean' ? user.emailVerified : null,
  };
};

type Outcome =
  | { kind: 'allow' }
  | { kind: 'unauthenticated' }
  | { kind: 'forbidden'; message: string };

/**
 * Enforces `@RequirePermission` (ALL-of) and `@PermissionScope` on HTTP
 * controllers and GraphQL resolvers.
 *
 * The caller is read with `getAuthUser` from `@nl-framework/auth`, i.e. only
 * what the auth middleware/guards stored, never a caller-supplied
 * `context.user`. Run it after the auth guard: `@UseGuards(AuthGuard,
 * PermissionsGuard)`, or register it globally after the auth guard.
 *
 * Denials: HTTP gets `401`/`403` JSON responses; GraphQL gets a
 * `GraphQLError` with `extensions.code` `UNAUTHENTICATED`/`FORBIDDEN`.
 * Other transports (e.g. microservices) are denied when constrained.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly rbac: RbacService) {}

  async canActivate(context: HttpExecutionContext | GraphqlExecutionContext | unknown): Promise<GuardDecision> {
    if (isHttpContext(context)) {
      return this.handleHttp(context);
    }
    if (isGraphqlContext(context)) {
      return this.handleGraphql(context);
    }
    const generic = context as { getClass?: () => object | undefined; getHandlerName?: () => string | undefined };
    const target = generic?.getClass?.();
    if (!target) {
      return true;
    }
    return readPermissionRequirement(target, generic.getHandlerName?.()).permissions.length === 0;
  }

  private async handleHttp(context: HttpExecutionContext): Promise<GuardDecision> {
    const target = context.getClass?.() ?? context.getRoute?.()?.controller;
    const handlerName = context.getHandlerName?.() ?? context.getRoute?.()?.handlerName;
    if (!target) {
      return true;
    }
    const requirement = readPermissionRequirement(target, handlerName);
    if (!requirement.permissions.length) {
      return true;
    }

    const request = context.context;
    const outcome = await this.evaluate(requirement, context, () =>
      resolveScopeFromHttp(requirement.scope!, {
        params: request?.params,
        query: request?.query,
        body: request?.body,
        bodyUnparsed: request?.body === undefined && request?.request?.body != null,
      }),
    );
    switch (outcome.kind) {
      case 'allow':
        return true;
      case 'unauthenticated':
        return jsonResponse(401, 'Unauthorized', 'Authentication required');
      default:
        return jsonResponse(403, 'Forbidden', outcome.message);
    }
  }

  private async handleGraphql(context: GraphqlExecutionContext): Promise<GuardDecision> {
    const target = context.getResolverClass?.();
    if (!target) {
      return true;
    }
    const requirement = readPermissionRequirement(target, context.getResolverHandlerName?.());
    if (!requirement.permissions.length) {
      return true;
    }

    const outcome = await this.evaluate(requirement, context, () =>
      resolveScopeFromArgs(requirement.scope!, context.getArgs?.() ?? {}),
    );
    if (outcome.kind === 'allow') {
      return true;
    }
    if (outcome.kind === 'unauthenticated') {
      throw new GraphQLError('Authentication required', {
        extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } },
      });
    }
    throw new GraphQLError(outcome.message, {
      extensions: { code: 'FORBIDDEN', http: { status: 403 } },
    });
  }

  private async evaluate(
    requirement: PermissionRequirement,
    authSource: unknown,
    resolveScope: () => RbacScope | null,
  ): Promise<Outcome> {
    const subject = readSubject(authSource);
    if (!subject) {
      return { kind: 'unauthenticated' };
    }

    let scope: RbacScope | null = null;
    if (requirement.scope) {
      scope = resolveScope();
      // A missing, blank or ambiguous scope id must never fall back to a
      // global-only check.
      if (!scope) {
        return {
          kind: 'forbidden',
          message: `Forbidden: a valid "${requirement.scope.path}" is required to authorize this ${requirement.scope.type} operation`,
        };
      }
    }

    const allowed = await this.rbac.canAll(subject, requirement.permissions, scope);
    return allowed
      ? { kind: 'allow' }
      : { kind: 'forbidden', message: `Forbidden: missing permission ${requirement.permissions.join(', ')}` };
  }
}

let globalGuardRegistered = false;

/**
 * Registers {@link PermissionsGuard} as a global HTTP + GraphQL guard
 * (idempotent). Global guards run in registration order, so register the auth
 * guard first.
 */
export const registerPermissionsGuard = (): void => {
  if (globalGuardRegistered) {
    return;
  }
  registerHttpGuard(PermissionsGuard);
  registerGraphqlGuard(PermissionsGuard);
  globalGuardRegistered = true;
};

/** Test helper: lets {@link registerPermissionsGuard} register again after the guard registries were cleared. */
export const resetPermissionsGuardRegistration = (): void => {
  globalGuardRegistered = false;
};
