import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  clearExceptionFilters,
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  type HttpApplication,
} from '@nl-framework/http';
import {
  Field,
  GraphqlMetadataStorage,
  GraphqlSchemaBuilder,
  ObjectType,
  Query,
  Resolver,
} from '@nl-framework/graphql';
import { CurrentSession, CurrentUser, getAuthPrincipal, getAuthUser } from '../src/current-user';
import { setRequestAuth } from '../src/http/middleware';

const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');
const payload = { session: { id: 's1' }, user: { id: 'u1', email: 'a@b.test' } } as never;

describe('getAuthPrincipal / getAuthUser', () => {
  it('reads the session from every context shape the framework produces', () => {
    const requestContext = { [AUTH_STATE]: payload };
    const graphqlContext = { [AUTH_STATE]: payload, auth: payload };

    expect(getAuthPrincipal(requestContext)).toBe(payload);
    expect(getAuthPrincipal({ context: requestContext, getRequest: () => null })).toBe(payload);
    expect(getAuthPrincipal({ getContext: () => graphqlContext })).toBe(payload);
    expect(getAuthPrincipal({ req: { [AUTH_STATE]: payload } })).toBe(payload);
    expect(getAuthUser<{ id: string }>(graphqlContext)?.id).toBe('u1');
  });

  it('returns null for anonymous requests and ignores a caller-set context.user', () => {
    expect(getAuthPrincipal({ [AUTH_STATE]: null })).toBeNull();
    expect(getAuthUser({ user: { id: 'spoofed' } })).toBeNull();
    // e.g. connectionParams spread into a subscription context
    expect(getAuthUser({ getContext: () => ({ auth: { user: { id: 'admin' } } }) })).toBeNull();
    expect(getAuthUser(undefined)).toBeNull();
  });
});

describe('@CurrentUser on GraphQL resolvers', () => {
  beforeEach(() => GraphqlMetadataStorage.get().clear());

  it('injects the user, a property of it, and the session', async () => {
    @ObjectType()
    class Me {
      @Field()
      id!: string;
      @Field()
      email!: string;
      @Field()
      sessionId!: string;
    }

    @Resolver(() => Me)
    class MeResolver {
      @Query(() => Me, { nullable: true })
      me(
        @CurrentUser() user: { id: string; email: string } | null,
        @CurrentUser('email') email: string | null,
        @CurrentSession() session: { session: { id: string } } | null,
      ) {
        if (!user) return null;
        return { id: user.id, email: email!, sessionId: session!.session.id };
      }
    }

    const { resolvers } = new GraphqlSchemaBuilder().build([new MeResolver()]);
    const signedIn = await resolvers.Query.me({}, {}, { [AUTH_STATE]: payload }, {});
    expect(signedIn).toEqual({ id: 'u1', email: 'a@b.test', sessionId: 's1' });
    expect(await resolvers.Query.me({}, {}, {}, {})).toBeNull();
  });
});

describe('@CurrentUser on HTTP controllers', () => {
  let app: HttpApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    clearHttpGuards();
    clearHttpInterceptors();
    clearExceptionFilters();
    clearHttpRouteRegistrars();
  });

  it('injects the user the auth middleware resolved', async () => {
    @Controller('/me')
    class MeController {
      @Get()
      me(@CurrentUser('id') id: string | null, @CurrentUser() user: unknown) {
        return { id, signedIn: user !== null };
      }
    }

    @Module({ controllers: [MeController] })
    class MeModule {}

    app = await createHttpApplication(MeModule, {
      middleware: [
        async (context, next) => {
          if (context.request.headers.get('x-test-user')) {
            setRequestAuth(context, payload);
          }
          return next();
        },
      ],
    });
    const anonymous = await app.handle(new Request('http://local/me'));
    expect(await anonymous.json()).toEqual({ id: null, signedIn: false });

    const signedIn = await app.handle(
      new Request('http://local/me', { headers: { 'x-test-user': '1' } }),
    );
    expect(await signedIn.json()).toEqual({ id: 'u1', signedIn: true });
  });
});
