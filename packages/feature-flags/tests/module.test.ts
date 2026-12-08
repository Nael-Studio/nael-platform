import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import { setRequestAuth } from '@nl-framework/auth';
import {
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  registerHttpGuard,
  UseGuards,
  type HttpApplication,
} from '@nl-framework/http';
import {
  clearGraphqlGuards,
  createGraphqlApplication,
  GraphqlMetadataStorage,
  Query,
  Resolver,
  type GraphqlApplication,
} from '@nl-framework/graphql';
import { getConnectionToken } from '@nl-framework/orm';
import {
  FeatureExempt,
  FeatureFlagsModule,
  FeatureFlagsService,
  FeatureGuard,
  InMemoryFeatureFlagStore,
  MongoFeatureFlagStore,
  RequireFeature,
  mongoFeatureFlagStore,
  resetFeatureGuard,
  type FeatureFlagCatalog,
  type FeatureFlagCollection,
} from '../src';

const ORIGIN = 'http://flags.local';

const CATALOG: FeatureFlagCatalog = [
  { key: 'reports', defaultEnabled: false, targeting: { enabledForUsers: ['alice'] } },
  { key: 'search' },
];

const cleanup = () => {
  clearHttpGuards();
  clearHttpInterceptors();
  clearHttpRouteRegistrars();
  clearGraphqlGuards();
  resetFeatureGuard();
};

/** Stands in for the auth guard: reads `x-user` and parks it where `getAuthUser` looks. */
const fakeAuthGuard = (context: { getRequest(): Request; context: never }) => {
  const id = context.getRequest().headers.get('x-user');
  if (id) setRequestAuth(context.context, { session: {}, user: { id } } as never);
  return true;
};

// --- HTTP -------------------------------------------------------------------

describe('FeatureFlagsModule over HTTP', () => {
  let app: HttpApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    cleanup();
  });

  @Controller('/reports')
  @RequireFeature('reports')
  class ReportsController {
    @Get('/')
    list() {
      return { ok: true };
    }

    @Get('/ingest')
    @FeatureExempt()
    ingest() {
      return { ingested: true };
    }
  }

  @Controller('/search')
  @UseGuards(FeatureGuard)
  @RequireFeature('search')
  class SearchController {
    @Get('/')
    search() {
      return { ok: true };
    }
  }

  const bootstrap = async (flags: ReturnType<typeof FeatureFlagsModule.forRoot>) => {
    @Module({ imports: [flags], controllers: [ReportsController, SearchController] })
    class RootModule {}
    app = await createHttpApplication(RootModule, { port: 0 });
    return app;
  };

  it('seeds at startup and gates routes through the global guard', async () => {
    registerHttpGuard(fakeAuthGuard as never);
    const http = await bootstrap(FeatureFlagsModule.forRoot({ catalog: CATALOG, global: true }));

    const anonymous = await http.handle(new Request(`${ORIGIN}/reports`));
    expect(anonymous.status).toBe(404);

    const alice = await http.handle(new Request(`${ORIGIN}/reports`, { headers: { 'x-user': 'alice' } }));
    expect(alice.status).toBe(200);

    const exempt = await http.handle(new Request(`${ORIGIN}/reports/ingest`));
    expect(exempt.status).toBe(200);

    const service = await http.get(FeatureFlagsService);
    expect((await service.list()).map((flag) => flag.key)).toEqual(['reports', 'search']);

    await service.set('reports', true);
    expect((await http.handle(new Request(`${ORIGIN}/reports`))).status).toBe(200);
  });

  it('works with @UseGuards(FeatureGuard) when not global', async () => {
    const store = new InMemoryFeatureFlagStore([{ key: 'search', enabled: false }]);
    const http = await bootstrap(FeatureFlagsModule.forRoot({ catalog: CATALOG, store }));

    // Seeding left the stored value alone.
    expect((await http.handle(new Request(`${ORIGIN}/search`))).status).toBe(404);
    // Not global, and ReportsController has no @UseGuards: its gate is not enforced.
    expect((await http.handle(new Request(`${ORIGIN}/reports`))).status).toBe(200);
  });

  it('resolves options and store through forRootAsync', async () => {
    const store = new InMemoryFeatureFlagStore();
    @Module({
      providers: [{ provide: 'FLAG_STORE', useValue: store }],
      exports: ['FLAG_STORE'],
    })
    class StoreModule {}

    const http = await bootstrap(
      FeatureFlagsModule.forRootAsync({
        imports: [StoreModule],
        inject: ['FLAG_STORE'],
        useFactory: (injected: InMemoryFeatureFlagStore) => ({
          catalog: CATALOG,
          store: injected,
          denial: { httpStatus: 403 },
        }),
        global: true,
      }),
    );

    expect((await http.handle(new Request(`${ORIGIN}/reports`))).status).toBe(403);
    expect((await store.get('reports'))?.enabled).toBe(false);
  });
});

// --- GraphQL ----------------------------------------------------------------

describe('FeatureFlagsModule over GraphQL', () => {
  let app: GraphqlApplication | undefined;

  beforeEach(() => GraphqlMetadataStorage.get().clear());
  afterEach(async () => {
    await app?.close();
    app = undefined;
    cleanup();
  });

  const buildModule = (flags: ReturnType<typeof FeatureFlagsModule.forRoot>) => {
    @Resolver()
    @RequireFeature('reports')
    class ReportsResolver {
      @Query(() => String)
      report(): string {
        return 'report';
      }

      @Query(() => String)
      @FeatureExempt()
      health(): string {
        return 'ok';
      }
    }

    @Module({ imports: [flags], resolvers: [ReportsResolver] })
    class RootModule {}
    return RootModule;
  };

  const start = async () => {
    app = await createGraphqlApplication(
      buildModule(FeatureFlagsModule.forRoot({ catalog: CATALOG, global: true })),
      {
        path: '/graphql',
        context: ({ req }: { req?: { headers?: Record<string, string> } }) => {
          const id = req?.headers?.['x-user'];
          return id ? { [Symbol.for('@nl-framework/auth/request-state')]: { session: {}, user: { id } } } : {};
        },
      } as never,
    );
    return app;
  };

  it('rejects a disabled feature with a FEATURE_DISABLED error', async () => {
    const gql = await start();
    const result = await gql.execute({ query: '{ report }' });
    expect(result.data?.report ?? null).toBeNull();
    expect(result.errors?.[0]?.message).toBe('Feature "reports" is not enabled');
    expect(result.errors?.[0]?.extensions?.code).toBe('FEATURE_DISABLED');
  });

  it('serves targeted users and exempt fields', async () => {
    const gql = await start();
    expect((await gql.execute({ query: '{ health }' })).data).toEqual({ health: 'ok' });
    const alice = await gql.execute({ query: '{ report }', headers: { 'x-user': 'alice' } });
    expect(alice.errors).toBeUndefined();
    expect(alice.data).toEqual({ report: 'report' });
  });
});

// --- Mongo store ------------------------------------------------------------

/** Just enough of a Mongo collection for the store, including upsert semantics. */
class FakeCollection implements FeatureFlagCollection {
  docs: Record<string, unknown>[] = [];
  indexes: unknown[] = [];

  find() {
    return { toArray: async () => this.docs.map((doc) => ({ ...doc })) };
  }
  async findOne(filter: Record<string, unknown>) {
    const doc = this.docs.find((d) => d.key === filter.key);
    return doc ? { ...doc } : null;
  }
  async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) {
    const doc = this.docs.find((d) => d.key === filter.key);
    if (doc) {
      Object.assign(doc, (update.$set as object) ?? {});
      return { upsertedCount: 0 };
    }
    if (!options?.upsert) return { upsertedCount: 0 };
    this.docs.push({ _id: `id-${this.docs.length}`, ...(update.$setOnInsert as object), ...(update.$set as object) });
    return { upsertedCount: 1 };
  }
  async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
    const doc = this.docs.find((d) => d.key === filter.key);
    if (!doc) return null;
    Object.assign(doc, update.$set as object);
    return { ...doc };
  }
  async createIndex(spec: Record<string, unknown>, options?: Record<string, unknown>) {
    this.indexes.push({ spec, options });
    return 'ok';
  }
}

describe('MongoFeatureFlagStore', () => {
  afterEach(cleanup);

  it('seeds with $setOnInsert and never overwrites', async () => {
    const collection = new FakeCollection();
    const store = new MongoFeatureFlagStore({ db: { collection: () => collection } });

    expect(await store.insertIfMissing({ key: 'a', enabled: true })).toBe(true);
    expect(await store.insertIfMissing({ key: 'a', enabled: false })).toBe(false);
    expect(await store.get('a')).toEqual({ key: 'a', enabled: true });
    expect(collection.indexes).toEqual([
      { spec: { key: 1 }, options: { unique: true, name: 'feature_flags_key_unique' } },
    ]);
  });

  it('treats a duplicate-key race as "already present"', async () => {
    const collection = new FakeCollection();
    collection.updateOne = async () => {
      throw Object.assign(new Error('E11000'), { code: 11000 });
    };
    const store = new MongoFeatureFlagStore({ db: { collection: () => collection } });
    expect(await store.insertIfMissing({ key: 'a', enabled: true })).toBe(false);
  });

  it('updates with $set, strips _id and returns null for unknown keys', async () => {
    const collection = new FakeCollection();
    const store = new MongoFeatureFlagStore({ db: { collection: () => collection } });
    await store.insertIfMissing({ key: 'a', enabled: false });

    const updatedAt = new Date();
    const updated = await store.update('a', {
      enabled: true,
      enabledForUsers: ['x', 'x '],
      updatedBy: undefined,
      updatedAt,
    });
    expect(updated).toEqual({ key: 'a', enabled: true, enabledForUsers: ['x'], updatedAt });
    expect(await store.update('missing', { enabled: true, updatedAt })).toBeNull();
    expect(await store.list()).toEqual([{ key: 'a', enabled: true, enabledForUsers: ['x'], updatedAt }]);
  });

  it('is built on the ORM connection by mongoFeatureFlagStore()', async () => {
    const collection = new FakeCollection();
    const names: string[] = [];
    const connection = {
      ensureConnection: async () => undefined,
      getDatabase: () => ({
        collection: (name: string) => {
          names.push(name);
          return collection;
        },
      }),
    };

    @Module({
      providers: [{ provide: getConnectionToken(), useValue: connection }],
      exports: [getConnectionToken()],
    })
    class FakeOrmModule {}

    @Module({
      imports: [
        FakeOrmModule,
        FeatureFlagsModule.forRoot({
          catalog: CATALOG,
          store: mongoFeatureFlagStore({ collection: 'flags' }),
        }),
      ],
    })
    class RootModule {}

    const app = await createHttpApplication(RootModule, { port: 0 });
    try {
      const service = await app.get(FeatureFlagsService);
      expect(await service.isEnabled('search')).toBe(true);
      expect(names[0]).toBe('flags');
      expect(collection.docs.map((doc) => doc.key)).toEqual(['reports', 'search']);
    } finally {
      await app.close();
    }
  });
});
