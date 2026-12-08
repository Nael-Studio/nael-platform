# @nl-framework/feature-flags

Feature flags for nl-framework: a flag **catalog** seeded into a store at
startup, optional per-user / role / percentage **targeting**, and
`@RequireFeature()` to gate HTTP controllers and GraphQL resolvers.

A flag answers "does this area exist here at all"; it is separate from
authorization ("may this person use it"). Use both: a switched-off feature is
hidden even from a user holding every permission.

## Installation

```bash
bun add @nl-framework/feature-flags
```

Peer dependencies: `@nl-framework/core`, `http`, `graphql`, `auth`, `logger`, `orm`.

## Usage

```ts
import { Module } from '@nl-framework/core';
import { OrmModule, createMongoDriver } from '@nl-framework/orm';
import {
  FeatureFlagsModule,
  mongoFeatureFlagStore,
  type FeatureFlagCatalog,
} from '@nl-framework/feature-flags';

export const FEATURES: FeatureFlagCatalog = [
  { key: 'reports', description: 'Reporting area' },                 // seeded on
  { key: 'billing-v2', description: 'New billing', defaultEnabled: false }, // ships dark
  {
    key: 'search',
    defaultEnabled: false,
    metadata: { label: 'Search', group: 'Labs' },
    targeting: { enabledForRoles: ['admin'], rolloutPercentage: 10 },
  },
];

@Module({
  imports: [
    OrmModule.forRoot({ driver: createMongoDriver({ uri, dbName }) }),
    FeatureFlagsModule.forRoot({
      catalog: FEATURES,
      store: mongoFeatureFlagStore(),   // default: InMemoryFeatureFlagStore
      cacheTtlMs: 15_000,               // default 15s, 0 disables
      global: true,                     // register FeatureGuard for HTTP + GraphQL
    }),
  ],
})
export class AppModule {}
```

Gate handlers:

```ts
import { Controller } from '@nl-framework/core';
import { Get } from '@nl-framework/http';
import { Resolver, Query } from '@nl-framework/graphql';
import { RequireFeature, FeatureExempt } from '@nl-framework/feature-flags';

@Controller('/reports')
@RequireFeature('reports')            // class level: new handlers inherit the gate
export class ReportsController {
  @Get('/')
  list() {}

  @Get('/ingest')
  @FeatureExempt()                     // machine callers keep working while hidden
  ingest() {}
}

@Resolver()
@RequireFeature('reports')
export class ReportsResolver {
  @Query(() => [Report])
  @RequireFeature('billing-v2')        // handler level replaces the class key
  invoices() {}
}
```

Without `global: true`, add `@UseGuards(FeatureGuard)` (from `@nl-framework/http`)
where you need it, or call `registerFeatureGuard()` yourself.

Read and change flags in code:

```ts
constructor(private readonly flags: FeatureFlagsService) {}

await this.flags.isEnabled('reports');                         // global state
await this.flags.isEnabled('search', user.id);                 // with targeting
await this.flags.isEnabled('search', { userId, roles: ['admin'] });
await this.flags.enabledKeys({ userId });                      // e.g. for a UI
await this.flags.list();                                       // catalog order
await this.flags.set('billing-v2', true, { updatedBy: admin.id });
await this.flags.update('search', { rolloutPercentage: 50, disabledForUsers: ['u-13'] });
```

The package deliberately ships no admin endpoint: expose `list`/`update` from
your own resolver or controller behind your own authorization.

## Seeding

At startup every catalog entry without a stored row is inserted with
`defaultEnabled` (default **`true`**, so adding an existing area to the catalog
changes nothing) plus any initial `targeting` and `metadata`. Stored rows are
**never** modified, so a deploy cannot resurrect a feature an admin switched
off. The Mongo store seeds with an upsert + `$setOnInsert`, so replicas racing
to seed are safe. Pass `seed: false` to skip.

## Evaluation

Highest precedence first:

1. user in `disabledForUsers` → off
2. user in `enabledForUsers` → on
3. global `enabled` → on
4. one of the caller's roles in `enabledForRoles` → on
5. user's stable bucket (FNV-1a of `<key>:<userId>`, 0-99) < `rolloutPercentage` → on
6. otherwise off

Anonymous callers only see the global switch (and role targeting, if your
context resolver supplies roles). A key with no stored row answers
`unknownFlagEnabled` (default `true`, fail open, logged once per key).

## The guard

`FeatureGuard` reads the caller with `getAuthUser()` from `@nl-framework/auth`,
so register it **after** the auth guard (global guards run in registration
order). The default `contextResolver` maps `user.id` to `userId` and
`user.roles` (array) or `user.role` (comma-separated) to `roles`; pass your own
to look roles up elsewhere:

```ts
FeatureFlagsModule.forRoot({
  catalog,
  contextResolver: async (user) => ({
    userId: user?.id as string | undefined,
    roles: user ? await rbac.roleSlugsOf(String(user.id)) : [],
  }),
});
```

When a feature is off:

| Transport | Default | Option |
|-----------|---------|--------|
| HTTP | `404` with `{ "message": "Not Found" }` (the feature is not revealed) | `denial.httpStatus`, `denial.exposeFeatureKey` |
| GraphQL | error `Feature "<key>" is not enabled`, `extensions.code = "FEATURE_DISABLED"`, `extensions.details.feature` | `denial.graphqlCode`, `denial.exposeFeatureKey` |
| Other (e.g. microservices) | `false` | - |

`exposeFeatureKey` accepts a boolean or `{ http?: boolean; graphql?: boolean }`.

Note that `@Public()` GraphQL resolvers skip **all** guards, including this one.

## Caching

The whole flag set is cached in-process for `cacheTtlMs`. `set`/`update`
invalidate the local cache immediately; other replicas see the change when
their TTL lapses. `invalidate()` drops the cache by hand.

## Stores

- `InMemoryFeatureFlagStore` (default): process-local, for tests and single instances.
- `MongoFeatureFlagStore`: one document per flag in `feature_flags` (unique
  index on `key`). Build it from an ORM connection with
  `mongoFeatureFlagStore({ connectionName?, collection? })`, or directly with
  `new MongoFeatureFlagStore({ connection })` / `new MongoFeatureFlagStore({ db })`.
- Your own: implement `FeatureFlagStore` (`list`, `get`, `insertIfMissing`,
  `update`). `insertIfMissing` must never overwrite.

## Async configuration

```ts
FeatureFlagsModule.forRootAsync({
  imports: [ConfigModule],
  inject: [ConfigService, getConnectionToken()],
  useFactory: (config: ConfigService, connection: OrmConnection) => ({
    catalog: FEATURES,
    store: new MongoFeatureFlagStore({ connection }),
    cacheTtlMs: config.get('flags.cacheTtlMs'),
  }),
  global: true,
});
```
