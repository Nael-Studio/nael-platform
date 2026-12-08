# @nl-framework/rbac

Database-backed roles and **resource-scoped** permissions for nl-framework.

- A code-defined **permission catalog** (keys, descriptions, groups) with optional built-in system roles.
- **Role CRUD** and **role assignments**, globally or on a scope such as `{ type: 'project', id: 'p-42' }`.
- `@RequirePermission(...)` (ALL-of) and `@PermissionScope(...)`, enforced by `PermissionsGuard` on HTTP controllers and GraphQL resolvers.
- **Super-admins** by email or user id, **identity-only** permissions for service accounts, a short TTL cache.
- Pluggable `RbacStore`: MongoDB (through `@nl-framework/orm`) or in-memory.
- An adapter that feeds RBAC into `@nl-framework/auth`'s `RolesGuard` / `@Permissions`.

## Installation

```bash
bun add @nl-framework/rbac
```

Peer dependencies: `@nl-framework/core`, `@nl-framework/http`, `@nl-framework/graphql`, `@nl-framework/auth` and `graphql`. The Mongo store also needs `@nl-framework/orm`, which is optional otherwise.

## Catalog

```ts
import { defineRbacCatalog } from '@nl-framework/rbac';

export const catalog = defineRbacCatalog({
  permissions: [
    { key: 'project:read', description: 'View projects', group: 'Projects' },
    { key: 'project:manage-members', description: 'Manage project members', group: 'Projects' },
    { key: 'role:create', description: 'Create roles', group: 'Administration' },
  ],
  // Optional. Upserted on boot, re-synced every time, immutable through RbacService.
  roles: [
    { id: 'admin', name: 'Administrator', permissions: ['*'] },
    { id: 'viewer', name: 'Viewer', permissions: ['project:read'] },
  ],
});
```

Role grants may use wildcards: `*` (everything) or `resource:*` (every action on a resource the catalog knows). Unknown keys are rejected unless `strictCatalog: false`.

## Module

```ts
import { Module } from '@nl-framework/core';
import { getConnectionToken, type OrmConnection } from '@nl-framework/orm';
import { RbacModule, createMongoRbacStoreFromOrm } from '@nl-framework/rbac';

@Module({
  imports: [
    RbacModule.forRootAsync({
      inject: [getConnectionToken()],
      useFactory: async (connection: OrmConnection) => ({
        catalog,
        store: await createMongoRbacStoreFromOrm(connection), // rbac_roles + rbac_role_assignments
        superAdmins: ['ops@example.com'],                    // break-glass, case-insensitive
        cacheTtlMs: 5_000,                                   // 0 disables caching
      }),
    }),
  ],
})
export class AppModule {}
```

Super-admin emails only count when the signed-in user's `emailVerified` is `true`, and are compared exactly (case-insensitive). An unverified address could belong to anyone who typed it at sign-up. If every sign-in path guarantees the address (for example a single-tenant SSO provider), pass `superAdmins: { emails, requireVerifiedEmail: false }`. Prefer `userIds` where you can.

`RbacModule.forRoot({ catalog, store?, superAdmins?, cacheTtlMs? })` is the synchronous form. Without a `store`, an in-memory store is used, which suits tests only.

## Guarding handlers

```ts
import { UseGuards } from '@nl-framework/core';
import { AuthGuard } from '@nl-framework/auth';
import { PermissionsGuard, PermissionScope, RequirePermission } from '@nl-framework/rbac';

@Resolver()
@UseGuards(AuthGuard, PermissionsGuard)
export class ProjectResolver {
  @Mutation(() => Boolean)
  @RequirePermission('project:manage-members')
  @PermissionScope('input.projectId', { type: 'project' })  // dotted GraphQL argument path
  addMember(@Arg('input') input: AddMemberInput) { ... }
}

@Controller('/projects')
@UseGuards(AuthGuard, PermissionsGuard)
export class ProjectsController {
  @Get('/:projectId')
  @RequirePermission('project:read')
  @PermissionScope('projectId', { type: 'project', source: 'param' })
  show() { ... }
}
```

- `@RequirePermission('a', 'b')` requires **all** listed permissions. Method-level metadata replaces class-level metadata.
- `@PermissionScope(path, { type, source })` reads the scope id from GraphQL args, or for HTTP from the route `param`, `query` or `body` (dotted path). With the default `source: 'auto'`, every HTTP source that has a value must agree. A missing, blank or conflicting id is **denied**, never downgraded to a global check.
- **Global** assignments satisfy every scope. **Scoped** assignments satisfy only their own scope, and a check without a scope sees global assignments only.
- The caller comes from `getAuthUser` (`@nl-framework/auth`), never from a caller-supplied `context.user`. Guards run before router middleware, so the auth guard must run first: list it first in `@UseGuards`, or register `PermissionsGuard` globally (`registerGlobalGuard: true` / `registerPermissionsGuard()`) **after** the auth guard.
- HTTP denials return `401` or `403` JSON. GraphQL denials throw a `GraphQLError` with `extensions.code` set to `UNAUTHENTICATED` or `FORBIDDEN`.

## Service

```ts
const role = await rbac.createRole({ name: 'Maintainer', permissions: ['project:*'] }, { actorId });
await rbac.updateRole(role.id, { permissions: ['project:read'] });
await rbac.assignRole(userId, role.id, { type: 'project', id: 'p-42' }); // omit the scope for a global grant
await rbac.unassignRole(userId, role.id, { type: 'project', id: 'p-42' });

await rbac.can(user, 'project:read', { type: 'project', id: 'p-42' }); // user: id string or { id, email }
await rbac.canAll(user, ['project:read', 'project:manage-members']);
await rbac.permissionsFor(user, scope);   // grants with wildcards left as-is
await rbac.rolesFor(user, scope);
rbac.listPermissions();                   // the catalog, for a roles editor
```

Every write made through the service clears the cache. Writes made directly against the store show up once the TTL expires.

## Service accounts (identity-only permissions)

```ts
RbacModule.forRoot({
  catalog,
  identityOnlyPermissions: ['worker:callback'],
  identityPermissions: ({ id }) => (workerIds.includes(id) ? ['worker:callback'] : []),
});
```

Only `identityPermissions` can grant an identity-only permission. Roles, wildcards and super-admin status never satisfy it.

## Using RBAC with auth's `RolesGuard`

```ts
BetterAuthModule.forRootAsync({
  imports: [RbacModule.forRoot({ catalog })],
  inject: [RbacService],
  useFactory: (rbac: RbacService) => ({
    ...,
    authorization: {
      permissionsResolver: rbacPermissionsResolver(rbac), // wildcards expanded for exact matching
      rolesResolver: rbacRolesResolver(rbac),             // role ids + names, for @Roles
    },
  }),
});
```

With a synchronous `BetterAuthModule.forRoot`, create `const bridge = createRbacAuthorization()`, pass `bridge.permissionsResolver` to auth and `authorizationBridge: bridge` to `RbacModule.forRoot`. Pass `{ tenantScopeType: 'org' }` so the tenant that auth resolves counts as a scope.
