import { createHttpParamDecorator } from '@nl-framework/http';
import { createGraphqlParamDecorator } from '@nl-framework/graphql';
import type { BetterAuthSessionPayload } from './types';

/**
 * The key under which `AuthGuard`, `MultiTenantAuthGuard` and the Better Auth
 * middleware park the resolved session, on both the HTTP `RequestContext` and the
 * GraphQL context. A registered symbol, so every copy of this package agrees.
 */
const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');

type AuthCarrier = {
  [AUTH_STATE]?: BetterAuthSessionPayload | null;
};

const readCarrier = (value: unknown): BetterAuthSessionPayload | null | undefined => {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const carrier = value as AuthCarrier;
  // Only the registered symbol is trusted. A plain `auth` property can be set by
  // a context factory or a subscription `onConnect` from client-supplied data.
  if (AUTH_STATE in carrier) {
    return carrier[AUTH_STATE] ?? null;
  }
  return undefined;
};

/**
 * Anything a handler, guard or interceptor holds that can carry the session:
 * an HTTP or GraphQL execution context (from a guard), a `RequestContext`, a
 * GraphQL context object, or a context that nests the request under `req`.
 */
export type AuthSource = unknown;

/**
 * Returns the authenticated session (`{ session, user }`) for the current HTTP
 * request or GraphQL operation, or `null` when nobody is signed in.
 *
 * This is the one place that knows where the auth guards and middleware store
 * the session, so guards, interceptors and decorators never disagree about who
 * is calling. It reads only what the framework itself stored (under a registered
 * symbol), never a caller-supplied `context.user` or `context.auth`.
 */
export const getAuthPrincipal = (source: AuthSource): BetterAuthSessionPayload | null => {
  if (!source || typeof source !== 'object') {
    return null;
  }

  const candidate = source as {
    context?: unknown;
    getContext?: () => unknown;
    req?: unknown;
    request?: unknown;
  };

  const sources: unknown[] = [];
  if (typeof candidate.getContext === 'function') {
    // GraphqlExecutionContext
    sources.push(candidate.getContext());
  }
  if (candidate.context && typeof candidate.context === 'object') {
    // HttpExecutionContext exposes its RequestContext as `context`.
    sources.push(candidate.context);
  }
  sources.push(source, candidate.req, candidate.request);

  for (const entry of sources) {
    const found = readCarrier(entry);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
};

/**
 * Returns the signed-in user record for the current request or operation, or
 * `null` when there is none. See {@link getAuthPrincipal}.
 */
export const getAuthUser = <TUser = BetterAuthSessionPayload['user']>(
  source: AuthSource,
): TUser | null => {
  const user = getAuthPrincipal(source)?.user as TUser | undefined;
  return user ?? null;
};

const pick = (user: unknown, property: string | undefined): unknown => {
  if (!user) {
    return null;
  }
  if (!property) {
    return user;
  }
  return (user as Record<string, unknown>)[property] ?? null;
};

const httpCurrentUser = createHttpParamDecorator<string, unknown>((property, context) =>
  pick(getAuthUser(context), property),
);
const graphqlCurrentUser = createGraphqlParamDecorator<string, unknown>((property, ctx) =>
  pick(getAuthUser(ctx.context), property),
);
const httpCurrentSession = createHttpParamDecorator<unknown, unknown>((_data, context) =>
  getAuthPrincipal(context),
);
const graphqlCurrentSession = createGraphqlParamDecorator<unknown, unknown>((_data, ctx) =>
  getAuthPrincipal(ctx.context),
);

const both =
  (http: ParameterDecorator, graphql: ParameterDecorator): ParameterDecorator =>
  (target, propertyKey, parameterIndex) => {
    // Register for both transports: the router reads only controller metadata and
    // the schema builder only resolver metadata, so one decorator serves both.
    http(target, propertyKey, parameterIndex);
    graphql(target, propertyKey, parameterIndex);
  };

/**
 * Injects the signed-in user into an HTTP controller handler or a GraphQL
 * resolver, or `null` when nobody is signed in. Pass a property name to inject
 * one field.
 *
 * ```ts
 * @Get('/me')
 * me(@CurrentUser() user: User | null) { ... }
 *
 * @Query(() => String)
 * myId(@CurrentUser('id') id: string) { ... }
 * ```
 *
 * It only reads the session; protect the handler with `AuthGuard` (or keep the
 * guard global) when a signed-in user is required.
 */
export const CurrentUser = (property?: string): ParameterDecorator =>
  both(httpCurrentUser(property), graphqlCurrentUser(property));

/**
 * Injects the full Better Auth session payload (`{ session, user }`), or `null`.
 */
export const CurrentSession = (): ParameterDecorator =>
  both(httpCurrentSession(), graphqlCurrentSession());
