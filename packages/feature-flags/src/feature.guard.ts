import { ApplicationException, Inject, Injectable, toGraphQLError } from '@nl-framework/core';
import { getAuthUser } from '@nl-framework/auth';
import type { CanActivate, GuardDecision, HttpExecutionContext } from '@nl-framework/http';
import type { GraphqlExecutionContext } from '@nl-framework/graphql';
import { FEATURE_FLAGS_OPTIONS } from './constants';
import { getRequiredFeature } from './decorators';
import { FeatureFlagsService } from './feature-flags.service';
import type { FeatureFlagContext, NormalizedFeatureFlagsOptions } from './interfaces';

type Transport = 'http' | 'graphql' | 'other';

interface GuardTarget {
  transport: Transport;
  classRef: object | undefined;
  handlerName: string | undefined;
}

const isHttpContext = (context: unknown): context is HttpExecutionContext =>
  Boolean(context) && typeof (context as HttpExecutionContext).getRequest === 'function';

const isGraphqlContext = (context: unknown): context is GraphqlExecutionContext =>
  Boolean(context) && typeof (context as GraphqlExecutionContext).getResolverClass === 'function';

const resolveTarget = (context: unknown): GuardTarget | null => {
  if (isHttpContext(context)) {
    const route = typeof context.getRoute === 'function' ? context.getRoute() : undefined;
    return {
      transport: 'http',
      classRef: context.getClass?.() ?? (route?.controller as object | undefined),
      handlerName: context.getHandlerName?.() ?? (route?.handlerName as string | undefined),
    };
  }
  if (isGraphqlContext(context)) {
    return {
      transport: 'graphql',
      classRef: context.getResolverClass(),
      handlerName: context.getResolverHandlerName(),
    };
  }
  // Microservice message handlers and other transports expose the generic accessors.
  const generic = context as { getClass?: () => object | undefined; getHandlerName?: () => string | undefined };
  if (generic && typeof generic.getClass === 'function') {
    return {
      transport: 'other',
      classRef: generic.getClass(),
      handlerName: generic.getHandlerName?.(),
    };
  }
  return null;
};

/** `user.roles` (array) or `user.role` (comma-separated, as Better Auth's admin plugin stores it). */
const rolesOf = (user: Record<string, unknown>): string[] => {
  if (Array.isArray(user.roles)) {
    return user.roles.map((role) => String(role));
  }
  if (typeof user.role === 'string') {
    return user.role
      .split(',')
      .map((role) => role.trim())
      .filter(Boolean);
  }
  return [];
};

/** The default `contextResolver`: user id plus roles from the user record. */
export const defaultFeatureContextResolver = (
  user: Record<string, unknown> | null,
): FeatureFlagContext => {
  if (!user) return {};
  const id = user.id ?? user._id;
  return {
    userId: id === undefined || id === null ? null : String(id),
    roles: rolesOf(user),
  };
};

/**
 * Enforces `@RequireFeature` on HTTP controllers and GraphQL resolvers (and,
 * where a transport exposes `getClass`/`getHandlerName`, message handlers).
 *
 * The caller is read with `getAuthUser` from `@nl-framework/auth`, so it must
 * run after the auth guard for per-user and role targeting to apply; an
 * anonymous caller gets each flag's global state.
 *
 * A disabled feature answers 404 over HTTP (configurable through `denial`) and
 * a GraphQL error whose `extensions.code` is `FEATURE_DISABLED`.
 */
@Injectable()
export class FeatureGuard implements CanActivate {
  constructor(
    private readonly featureFlags: FeatureFlagsService,
    @Inject(FEATURE_FLAGS_OPTIONS) private readonly options: NormalizedFeatureFlagsOptions,
  ) {}

  async canActivate(context: HttpExecutionContext | GraphqlExecutionContext | unknown): Promise<GuardDecision> {
    const target = resolveTarget(context);
    if (!target) {
      // Nothing identifies the handler, so nothing says it is gated.
      return true;
    }

    const feature = getRequiredFeature(target.classRef, target.handlerName);
    if (!feature) {
      return true;
    }

    const user = getAuthUser<Record<string, unknown>>(context);
    const flagContext = await this.options.contextResolver(user, context);
    if (await this.featureFlags.isEnabled(feature, flagContext)) {
      return true;
    }

    return this.deny(feature, target.transport);
  }

  private deny(feature: string, transport: Transport): GuardDecision {
    const { denial } = this.options;
    if (transport === 'graphql') {
      throw toGraphQLError(
        new ApplicationException(
          denial.graphqlCode,
          denial.exposeGraphql ? `Feature "${feature}" is not enabled` : 'Feature is not enabled',
          denial.exposeGraphql ? { feature } : undefined,
        ),
      );
    }
    if (transport === 'http') {
      const status = denial.httpStatus;
      const body = denial.exposeHttp
        ? { message: `Feature "${feature}" is not enabled`, feature }
        : { message: status === 404 ? 'Not Found' : 'Feature is not enabled' };
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return false;
  }
}
