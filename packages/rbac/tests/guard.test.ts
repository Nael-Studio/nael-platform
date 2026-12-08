import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Controller, Module, UseGuards } from '@nl-framework/core';
import {
  clearExceptionFilters,
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  Post,
  registerHttpGuard,
  type HttpApplication,
} from '@nl-framework/http';
import {
  Arg,
  Field,
  GraphqlMetadataStorage,
  GraphqlSchemaBuilder,
  InputType,
  Mutation,
  Query,
  Resolver,
} from '@nl-framework/graphql';
import { setRequestAuth } from '@nl-framework/auth';
import { GraphQLError } from 'graphql';
import { IsOptional, IsString } from 'class-validator';
import {
  InMemoryRbacStore,
  PermissionScope,
  PermissionsGuard,
  RbacModule,
  RequirePermission,
  type RbacStore,
} from '../src';
import { catalog, createService } from './helpers';

const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');

const users: Record<string, { id: string; email: string; emailVerified: boolean }> = {
  scoped: { id: 'u-scoped', email: 'scoped@example.com', emailVerified: true },
  global: { id: 'u-global', email: 'global@example.com', emailVerified: true },
  boss: { id: 'u-boss', email: 'boss@example.com', emailVerified: true },
  nobody: { id: 'u-nobody', email: 'nobody@example.com', emailVerified: true },
};

const seedAssignments = async (store: RbacStore) => {
  const now = new Date();
  await store.saveAssignment({
    id: 'a1',
    principalId: 'u-scoped',
    roleId: 'viewer',
    scope: { type: 'project', id: 'a' },
    assignedAt: now,
  });
  await store.saveAssignment({ id: 'a2', principalId: 'u-global', roleId: 'viewer', scope: null, assignedAt: now });
  // Roles referenced by assignments must exist before the service seeds system
  // roles; system roles are (re)written at boot, so this is safe.
  await store.saveRole({
    id: 'members',
    name: 'Members',
    permissions: ['project:manage-members'],
    system: false,
    createdAt: now,
    updatedAt: now,
  });
  await store.saveAssignment({
    id: 'a3',
    principalId: 'u-scoped',
    roleId: 'members',
    scope: { type: 'project', id: 'a' },
    assignedAt: now,
  });
};

describe('PermissionsGuard over HTTP', () => {
  let app: HttpApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    clearHttpGuards();
    clearHttpInterceptors();
    clearExceptionFilters();
    clearHttpRouteRegistrars();
  });

  const boot = async () => {
    @Controller('/projects')
    @UseGuards(PermissionsGuard)
    class ProjectsController {
      @Get('/:projectId')
      @RequirePermission('project:read')
      @PermissionScope('projectId', { type: 'project', source: 'param' })
      show() {
        return { ok: true };
      }

      @Post('/members')
      @RequirePermission('project:read', 'project:manage-members')
      @PermissionScope('input.projectId', { type: 'project', source: 'body' })
      addMember() {
        return { ok: true };
      }

      @Get('/admin/roles')
      @RequirePermission('role:create')
      admin() {
        return { ok: true };
      }

      @Get('/')
      list() {
        return { ok: true };
      }
    }

    const store = new InMemoryRbacStore();
    await seedAssignments(store);

    @Module({
      imports: [RbacModule.forRoot({ catalog, store, superAdmins: ['boss@example.com'] })],
      controllers: [ProjectsController],
    })
    class AppModule {}

    // Stands in for AuthGuard: guards run before router middleware, so the
    // session must be attached by a guard registered ahead of PermissionsGuard.
    registerHttpGuard((context) => {
      const who = context.getRequest().headers.get('x-user');
      const user = who ? users[who] : undefined;
      if (user) {
        setRequestAuth(context.context, { session: { id: `s-${user.id}` }, user } as never);
      }
      return true;
    });

    app = await createHttpApplication(AppModule);
    return app;
  };

  const call = (path: string, user?: string, init: RequestInit = {}) =>
    app!.handle(
      new Request(`http://rbac.local${path}`, {
        ...init,
        headers: { ...(user ? { 'x-user': user } : {}), ...(init.headers ?? {}) },
      }),
    );

  it('allows scoped grants on their own scope only', async () => {
    await boot();
    expect((await call('/projects/a', 'scoped')).status).toBe(200);
    const denied = await call('/projects/b', 'scoped');
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ statusCode: 403, error: 'Forbidden' });
  });

  it('lets global grants through on every scope', async () => {
    await boot();
    expect((await call('/projects/a', 'global')).status).toBe(200);
    expect((await call('/projects/zzz', 'global')).status).toBe(200);
  });

  it('reads a nested body path and requires ALL listed permissions', async () => {
    await boot();
    const post = (user: string, projectId?: string) =>
      call('/projects/members', user, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: projectId === undefined ? {} : { projectId } }),
      });
    expect((await post('scoped', 'a')).status).toBe(200);
    expect((await post('scoped', 'b')).status).toBe(403);
    // Global viewer has project:read but not manage-members.
    expect((await post('global', 'a')).status).toBe(403);
    // Missing scope argument never falls back to a global check.
    expect((await post('boss')).status).toBe(403);
  });

  it('lets super-admins through and denies everyone else', async () => {
    await boot();
    expect((await call('/projects/admin/roles', 'boss')).status).toBe(200);
    expect((await call('/projects/admin/roles', 'global')).status).toBe(403);
    expect((await call('/projects/admin/roles', 'nobody')).status).toBe(403);
  });

  it('returns 401 without a session and ignores unconstrained routes', async () => {
    await boot();
    expect((await call('/projects/a')).status).toBe(401);
    expect((await call('/projects')).status).toBe(200);
  });
});

describe('PermissionsGuard over GraphQL', () => {
  beforeEach(() => GraphqlMetadataStorage.get().clear());

  const build = async () => {
    @InputType()
    class AddMemberInput {
      @Field({ nullable: true })
      @IsOptional()
      @IsString()
      projectId?: string;

      @Field()
      @IsString()
      userId!: string;
    }

    @Resolver()
    class ProjectResolver {
      @Query(() => String)
      @UseGuards(PermissionsGuard)
      @RequirePermission('project:read')
      @PermissionScope('projectId', 'project')
      projectName(@Arg('projectId') projectId: string) {
        return `project ${projectId}`;
      }

      @Mutation(() => Boolean)
      @UseGuards(PermissionsGuard)
      @RequirePermission('project:manage-members')
      @PermissionScope('input.projectId', { type: 'project' })
      addMember(@Arg('input', () => AddMemberInput) _input: AddMemberInput) {
        return true;
      }
    }

    const store = new InMemoryRbacStore();
    await seedAssignments(store);
    const { service } = await createService({ superAdmins: ['boss@example.com'] }, store);
    const guard = new PermissionsGuard(service);
    const { resolvers } = new GraphqlSchemaBuilder().build([new ProjectResolver()], {
      guards: { resolve: async () => guard as never },
    });
    return resolvers as Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;
  };

  const ctx = (who?: string) => (who ? { [AUTH_STATE]: { session: {}, user: users[who] } } : {});
  const info = (fieldName: string, operation: 'query' | 'mutation') =>
    ({ fieldName, operation: { operation }, path: { key: fieldName } }) as never;

  const capture = async (promise: Promise<unknown>): Promise<GraphQLError> => {
    try {
      await promise;
    } catch (error) {
      return error as GraphQLError;
    }
    throw new Error('expected the resolver to throw');
  };

  it('scopes top-level arguments', async () => {
    const resolvers = await build();
    const query = resolvers.Query!.projectName!;
    expect(await query({}, { projectId: 'a' }, ctx('scoped'), info('projectName', 'query'))).toBe('project a');
    expect(await query({}, { projectId: 'b' }, ctx('global'), info('projectName', 'query'))).toBe('project b');

    const error = await capture(query({}, { projectId: 'b' }, ctx('scoped'), info('projectName', 'query')));
    expect(error).toBeInstanceOf(GraphQLError);
    expect(error.extensions.code).toBe('FORBIDDEN');
  });

  it('scopes nested input arguments and denies a missing scope', async () => {
    const resolvers = await build();
    const mutation = resolvers.Mutation!.addMember!;
    const args = (projectId?: string) => ({
      input: projectId === undefined ? { userId: 'x' } : { projectId, userId: 'x' },
    });

    expect(await mutation({}, args('a'), ctx('scoped'), info('addMember', 'mutation'))).toBe(true);
    expect((await capture(mutation({}, args('b'), ctx('scoped'), info('addMember', 'mutation')))).extensions.code).toBe(
      'FORBIDDEN',
    );
    expect((await capture(mutation({}, args(), ctx('boss'), info('addMember', 'mutation')))).extensions.code).toBe(
      'FORBIDDEN',
    );
    expect(await mutation({}, args('zzz'), ctx('boss'), info('addMember', 'mutation'))).toBe(true);
  });

  it('reports UNAUTHENTICATED without a session and ignores a spoofed context.user', async () => {
    const resolvers = await build();
    const query = resolvers.Query!.projectName!;
    const anonymous = await capture(query({}, { projectId: 'a' }, ctx(), info('projectName', 'query')));
    expect(anonymous.extensions.code).toBe('UNAUTHENTICATED');
    const spoofed = await capture(
      query({}, { projectId: 'a' }, { user: users.boss }, info('projectName', 'query')),
    );
    expect(spoofed.extensions.code).toBe('UNAUTHENTICATED');
  });
});
