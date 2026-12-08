import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Inject, Module } from '@nl-framework/core';
import {
  clearExceptionFilters,
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  registerHttpGuard,
  type HttpApplication,
} from '@nl-framework/http';
import { clearGraphqlGuards } from '@nl-framework/graphql';
import {
  normalizeAuthorizationOptions,
  Permissions,
  RolesGuard,
  setRequestAuth,
} from '@nl-framework/auth';
import {
  createRbacAuthorization,
  InMemoryRbacStore,
  rbacPermissionsResolver,
  rbacRolesResolver,
  RbacModule,
  RbacService,
  RequirePermission,
  resetPermissionsGuardRegistration,
} from '../src';
import { catalog, createService } from './helpers';

const STORE = Symbol('test-store');

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpGuards();
  clearGraphqlGuards();
  clearHttpInterceptors();
  clearExceptionFilters();
  clearHttpRouteRegistrars();
  resetPermissionsGuardRegistration();
});

const signIn = () =>
  registerHttpGuard((context) => {
    const id = context.getRequest().headers.get('x-user');
    if (id) {
      setRequestAuth(context.context, { session: {}, user: { id, email: `${id}@example.com`, emailVerified: true } } as never);
    }
    return true;
  });

describe('RbacModule', () => {
  it('forRootAsync resolves the store from DI, seeds system roles and can register the guard globally', async () => {
    const store = new InMemoryRbacStore();
    await store.saveAssignment({ id: 'x', principalId: 'u1', roleId: 'viewer', scope: null, assignedAt: new Date() });

    @Controller('/things')
    class ThingsController {
      constructor(@Inject(RbacService) private readonly rbac: RbacService) {}

      @Get('/')
      @RequirePermission('project:read')
      async list() {
        return { roles: (await this.rbac.listRoles()).map((role) => role.id).sort() };
      }
    }

    @Module({ providers: [{ provide: STORE, useValue: store }], exports: [STORE] })
    class StoreModule {}

    signIn();

    @Module({
      imports: [
        RbacModule.forRootAsync({
          imports: [StoreModule],
          inject: [STORE],
          useFactory: (injected: InMemoryRbacStore) => ({ catalog, store: injected }),
          registerGlobalGuard: true,
        }),
      ],
      controllers: [ThingsController],
    })
    class AppModule {}

    app = await createHttpApplication(AppModule);
    const allowed = await app.handle(new Request('http://rbac.local/things', { headers: { 'x-user': 'u1' } }));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ roles: ['admin', 'viewer'] });

    const denied = await app.handle(new Request('http://rbac.local/things', { headers: { 'x-user': 'u2' } }));
    expect(denied.status).toBe(403);
  });

  it('rejects a missing catalog and a negative TTL', () => {
    expect(() => RbacModule.forRoot({} as never)).toThrow(/catalog/);
    expect(() => RbacModule.forRoot({ catalog, cacheTtlMs: -1 })).toThrow(/cacheTtlMs/);
  });
});

describe('auth adapter', () => {
  const gqlContext = (user: { id: string; email?: string; emailVerified?: boolean }, resolverClass: object, handler: string) => ({
    getContext: () => ({ [Symbol.for('@nl-framework/auth/request-state')]: { session: {}, user } }),
    getResolverClass: () => resolverClass,
    getResolverHandlerName: () => handler,
    getArgs: () => ({}),
  });

  it('plugs RBAC into RolesGuard / @Permissions with wildcards expanded', async () => {
    const { service } = await createService({ superAdmins: ['boss@example.com'] });
    const role = await service.createRole({ name: 'Projects', permissions: ['project:*'] });
    await service.assignRole('u1', role.id);

    class Resolver {
      @Permissions('project:read', 'project:manage-members')
      manage() {}

      @Permissions('role:create')
      admin() {}
    }

    const guard = new RolesGuard(
      normalizeAuthorizationOptions({
        permissionsResolver: rbacPermissionsResolver(service),
        rolesResolver: rbacRolesResolver(service),
      }),
    );

    expect(await guard.canActivate(gqlContext({ id: 'u1' }, Resolver, 'manage') as never)).toBe(true);
    expect(await guard.canActivate(gqlContext({ id: 'u1' }, Resolver, 'admin') as never)).toBeInstanceOf(Response);
    expect(
      await guard.canActivate(gqlContext({ id: 'u9', email: 'boss@example.com', emailVerified: true }, Resolver, 'admin') as never),
    ).toBe(true);
  });

  it('maps the auth tenant to a scope when configured', async () => {
    const { service } = await createService();
    await service.assignRole('u1', 'viewer', { type: 'org', id: 'acme' });
    const resolver = rbacPermissionsResolver(service, { tenantScopeType: 'org' });
    expect(await resolver({}, { id: 'u1' }, 'acme')).toEqual(['project:read']);
    expect(await resolver({}, { id: 'u1' }, 'other')).toEqual([]);
    expect(await rbacPermissionsResolver(service)({}, { id: 'u1' }, 'acme')).toEqual([]);
    expect(await rbacRolesResolver(service, { tenantScopeType: 'org' })({}, { id: 'u1' }, 'acme')).toEqual([
      'viewer',
      'Viewer',
    ]);
    expect(await resolver({}, null)).toEqual([]);
  });

  it('createRbacAuthorization binds when the service boots', async () => {
    const bridge = createRbacAuthorization();
    await expect(Promise.resolve(bridge.permissionsResolver({}, { id: 'u1' }))).rejects.toThrow(/before RbacService/);
    const { service } = await createService({ authorizationBridge: bridge });
    await service.assignRole('u1', 'viewer');
    expect(await bridge.permissionsResolver({}, { id: 'u1' })).toEqual(['project:read']);
  });
});
