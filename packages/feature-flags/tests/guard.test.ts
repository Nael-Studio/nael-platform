import { describe, expect, it } from 'bun:test';
import { Controller } from '@nl-framework/core';
import { Logger } from '@nl-framework/logger';
import { setRequestAuth } from '@nl-framework/auth';
import { Get, type HttpExecutionContext, type RequestContext } from '@nl-framework/http';
import type { GraphqlContext, GraphqlExecutionContext } from '@nl-framework/graphql';
import { GraphQLError } from 'graphql';
import {
  FeatureExempt,
  FeatureFlagsService,
  FeatureGuard,
  InMemoryFeatureFlagStore,
  RequireFeature,
  getRequiredFeature,
  normalizeFeatureFlagsOptions,
  type FeatureFlagsModuleOptions,
} from '../src';

// --- Fixtures ---------------------------------------------------------------

@Controller('reports')
@RequireFeature('reports')
class ReportsController {
  @Get()
  list() {
    return 'ok';
  }

  @Get('ingest')
  @FeatureExempt()
  ingest() {
    return 'ok';
  }

  @Get('beta')
  @RequireFeature('beta')
  beta() {
    return 'ok';
  }
}

@Controller('open')
class OpenController {
  @Get()
  anything() {
    return 'ok';
  }
}

@FeatureExempt()
class ExemptController {
  @RequireFeature('beta')
  gated() {}

  free() {}
}

type User = { id: string; role?: string } | null;

const httpContext = (controller: object, handlerName: string, user: User): HttpExecutionContext => {
  const context = {} as RequestContext;
  if (user) setRequestAuth(context, { session: {}, user } as never);
  return {
    context,
    getRequest: () => new Request('http://localhost/x'),
    getRoute: () => ({ controller, handlerName, definition: {} }) as never,
    getClass: () => controller as never,
    getHandlerName: () => handlerName,
    getContainer: () => ({}) as never,
  } as unknown as HttpExecutionContext;
};

const graphqlContext = (resolverClass: object, handlerName: string, user: User): GraphqlExecutionContext => {
  const ctx = {} as GraphqlContext;
  if (user) (ctx as Record<symbol, unknown>)[Symbol.for('@nl-framework/auth/request-state')] = { session: {}, user };
  return {
    getContext: () => ctx as never,
    getArgs: () => ({}) as never,
    getInfo: () => ({}) as never,
    getParent: () => null as never,
    getResolverClass: () => resolverClass as never,
    getResolverHandlerName: () => handlerName,
    resolve: async () => undefined as never,
  } as unknown as GraphqlExecutionContext;
};

const createGuard = async (options: Partial<FeatureFlagsModuleOptions> = {}) => {
  const normalized = normalizeFeatureFlagsOptions({
    catalog: [
      { key: 'reports', defaultEnabled: false, targeting: { enabledForUsers: ['alice'], enabledForRoles: ['admin'] } },
      { key: 'beta', defaultEnabled: true },
    ],
    ...options,
  });
  const service = new FeatureFlagsService(normalized, new InMemoryFeatureFlagStore(), {
    create: () => new Logger({ transports: [{ log: () => undefined }] }),
  } as never);
  await service.seed();
  return { guard: new FeatureGuard(service, normalized), service };
};

// --- Metadata ---------------------------------------------------------------

describe('@RequireFeature / @FeatureExempt metadata', () => {
  it('reads the class-level feature for an undecorated handler', () => {
    expect(getRequiredFeature(ReportsController, 'list')).toBe('reports');
  });

  it('lets a handler-level key replace the class-level one', () => {
    expect(getRequiredFeature(ReportsController, 'beta')).toBe('beta');
  });

  it('lets a handler opt out of the class gate', () => {
    expect(getRequiredFeature(ReportsController, 'ingest')).toBeUndefined();
  });

  it('lets a handler opt back in under an exempt class', () => {
    expect(getRequiredFeature(ExemptController, 'gated')).toBe('beta');
    expect(getRequiredFeature(ExemptController, 'free')).toBeUndefined();
  });

  it('reports nothing for ungated handlers', () => {
    expect(getRequiredFeature(OpenController, 'anything')).toBeUndefined();
  });

  it('rejects an empty key', () => {
    expect(() => RequireFeature('')).toThrow();
  });
});

// --- HTTP -------------------------------------------------------------------

describe('FeatureGuard (HTTP)', () => {
  it('answers 404 without naming the feature when it is off', async () => {
    const { guard } = await createGuard();
    const decision = await guard.canActivate(httpContext(ReportsController, 'list', null));
    expect(decision).toBeInstanceOf(Response);
    const response = decision as Response;
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('reports');
  });

  it('allows a targeted user read through getAuthUser', async () => {
    const { guard } = await createGuard();
    expect(await guard.canActivate(httpContext(ReportsController, 'list', { id: 'alice' }))).toBe(true);
    expect(await guard.canActivate(httpContext(ReportsController, 'list', { id: 'bob' }))).toBeInstanceOf(Response);
  });

  it('targets roles from the user record', async () => {
    const { guard } = await createGuard();
    expect(
      await guard.canActivate(httpContext(ReportsController, 'list', { id: 'bob', role: 'user,admin' })),
    ).toBe(true);
  });

  it('ignores a caller-supplied context.user', async () => {
    const { guard } = await createGuard();
    const ctx = httpContext(ReportsController, 'list', null);
    (ctx.context as unknown as { user: unknown }).user = { id: 'alice' };
    expect(await guard.canActivate(ctx)).toBeInstanceOf(Response);
  });

  it('passes exempt, re-keyed and ungated handlers', async () => {
    const { guard } = await createGuard();
    expect(await guard.canActivate(httpContext(ReportsController, 'ingest', null))).toBe(true);
    expect(await guard.canActivate(httpContext(ReportsController, 'beta', null))).toBe(true);
    expect(await guard.canActivate(httpContext(OpenController, 'anything', null))).toBe(true);
  });

  it('follows set() immediately', async () => {
    const { guard, service } = await createGuard();
    await service.set('reports', true);
    expect(await guard.canActivate(httpContext(ReportsController, 'list', null))).toBe(true);
  });

  it('honours a configured status and key exposure', async () => {
    const { guard } = await createGuard({ denial: { httpStatus: 403, exposeFeatureKey: true } });
    const response = (await guard.canActivate(httpContext(ReportsController, 'list', null))) as Response;
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ message: 'Feature "reports" is not enabled', feature: 'reports' });
  });

  it('uses a custom context resolver', async () => {
    const { guard } = await createGuard({ contextResolver: () => ({ userId: 'alice' }) });
    expect(await guard.canActivate(httpContext(ReportsController, 'list', null))).toBe(true);
  });
});

// --- GraphQL ----------------------------------------------------------------

describe('FeatureGuard (GraphQL)', () => {
  it('throws a FEATURE_DISABLED GraphQL error naming the feature', async () => {
    const { guard } = await createGuard();
    const error = await guard
      .canActivate(graphqlContext(ReportsController, 'list', null))
      .then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(GraphQLError);
    expect((error as GraphQLError).extensions.code).toBe('FEATURE_DISABLED');
    expect((error as GraphQLError).message).toBe('Feature "reports" is not enabled');
    expect((error as GraphQLError).extensions.details).toEqual({ feature: 'reports' });
  });

  it('allows targeted users and exempt handlers', async () => {
    const { guard } = await createGuard();
    expect(await guard.canActivate(graphqlContext(ReportsController, 'list', { id: 'alice' }))).toBe(true);
    expect(await guard.canActivate(graphqlContext(ReportsController, 'ingest', null))).toBe(true);
  });

  it('honours a configured code and hides the key on request', async () => {
    const { guard } = await createGuard({
      denial: { graphqlCode: 'NOT_FOUND', exposeFeatureKey: { graphql: false } },
    });
    const error = (await guard
      .canActivate(graphqlContext(ReportsController, 'list', null))
      .catch((e: unknown) => e)) as GraphQLError;
    expect(error.extensions.code).toBe('NOT_FOUND');
    expect(error.message).not.toContain('reports');
  });
});

describe('FeatureGuard (other transports)', () => {
  it('returns false for a disabled feature on a generic context', async () => {
    const { guard } = await createGuard();
    const context = { getClass: () => ReportsController, getHandlerName: () => 'list', getPattern: () => 'x' };
    expect(await guard.canActivate(context)).toBe(false);
  });
});
