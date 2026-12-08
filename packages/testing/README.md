# @nl-framework/testing

First-party testing utilities for the NL Framework, mirroring `@nestjs/testing`
ergonomics. Build an application context with overridable providers, then drive
HTTP, GraphQL, and microservice handlers **in-process** — no port binding, no
Mongo, no Dapr, no network.

## Installation

```bash
bun add -d @nl-framework/testing
```

`@nl-framework/core` is a required peer. `@nl-framework/http`,
`@nl-framework/graphql`, and `@nl-framework/microservices` are **optional** peers
— you only need the ones whose transport you test (they are loaded lazily).

## The testing module

`Test.createTestingModule()` builds an `ApplicationContext` in which overrides are
registered **before any provider is instantiated**, so every dependent receives
the substitute rather than the original.

```ts
import { Test } from '@nl-framework/testing';

const moduleRef = await Test.createTestingModule({
  imports: [AppModule],
  providers: [/* extra providers */],
})
  .overrideProvider(UserService).useValue(mockUserService)
  .overrideProvider(CONFIG_TOKEN).useFactory({ factory: () => testConfig })
  .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
  .overrideInterceptor(CacheInterceptor).useValue(passthroughInterceptor)
  .overrideFilter(HttpExceptionFilter).useClass(TestFilter)
  .compile();

const service = await moduleRef.get(UserService);

// ...assertions...

await moduleRef.close(); // runs the shutdown lifecycle (onModuleDestroy)
```

Guards, interceptors, filters, and pipes all resolve through the container at
runtime, so `overrideGuard`/`overrideInterceptor`/`overrideFilter`/`overridePipe`
are token swaps handled by the same mechanism as `overrideProvider`.

Each override terminal supports `.useValue(v)`, `.useClass(C)`, and
`.useFactory({ factory, inject? })`.

## HTTP

No port is bound — requests go straight through `HttpApplication.handle`.

```ts
const app = await moduleRef.createHttpApplication();

const res = await app.request('/users/42', { headers: { 'x-token': 'secret' } });
// res is a standard Response

const { status, body } = await app.requestJson('/users', {
  method: 'POST',
  json: { name: 'Grace' }, // serialized, content-type defaulted to application/json
});
```

## GraphQL

Executes via Apollo's `executeOperation`, with the framework's scoped container
resolver attached so guards and interceptors run exactly as they would over HTTP.

```ts
const gql = await moduleRef.createGraphqlApplication();

const { data, errors } = await gql.execute<{ report: { message: string } }>({
  query: /* GraphQL */ `query ($score: Int!) { report(score: $score) { message } }`,
  variables: { score: 7 },
});
```

> The GraphQL schema metadata is a process-global singleton. If you declare types
> at module scope across several test files, reset it between cases with
> `GraphqlMetadataStorage.get().clear()` (and `clearGraphqlGuards()` /
> `clearGraphqlInterceptors()` if you register global ones).

## Microservices

Drives `MessageDispatcher` through an in-memory transport — no Dapr sidecar.

```ts
const harness = await moduleRef.createMicroserviceHarness();
// defaults to the module's discovered controllers; pass { controllers: [...] } to scope it

const result = await harness.send<number>('math.double', { value: 21 }); // 42
await harness.emit('math.logged', { value: 5 }); // fire-and-forget event
```

`InMemoryTransport` is also exported directly, e.g. to wire into
`createMicroservicesModule({ transport })`.

## Repositories (ORM)

`InMemoryRepository<T>` is a dependency-free, in-memory implementation of the full
`OrmRepository` contract — `find` / `findOne` / `findById` / `count` / `insertOne`
/ `insertMany` / `save` / `updateMany` / `softDelete` / `restore` / `deleteHard` /
`deleteMany`. It mirrors `MongoRepository`'s behavior: string `id` + `_id`
assignment, `timestamps`, and `softDelete` semantics, with a Mongo-style filter
matcher (`$and` / `$or` / `$in` / `$exists` / `$gt…$lte` / `$regex`, dot paths).
No real MongoDB, no `mongodb-memory-server`.

```ts
import { InMemoryRepository, createInMemoryRepository } from '@nl-framework/testing';
import { getRepositoryToken } from '@nl-framework/orm';

// Direct construction (defaults timestamps + softDelete to true, like @Document):
const repo = new InMemoryRepository(User, {
  seed: [{ name: 'Ada', age: 36 }],
});

// Or read timestamps/softDelete/collection straight from the entity's @Document:
const repo2 = await createInMemoryRepository(User, { seed: [/* ... */] });

const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
  .overrideProvider(getRepositoryToken(User))
  .useValue(repo)
  .compile();
```

Beyond the contract it also mirrors `paginate` (keyset, `_id` tiebreaker,
`{ items, nextCursor, hasMore }`), `bulkUpsert` (matches on **all** key fields,
returns `{ matchedCount, modifiedCount, upsertedCount }`), `findCursor`, and the
real return shapes: `updateMany` / `softDelete` / `deleteMany` / `deleteHard`
return counts, `updateOne` the updated document or `null`. Like the real
repository, `updateMany` skips soft-deleted documents unless `withDeleted`, and
updates take a partial entity (dotted keys set nested fields, `undefined` unsets);
a Mongo update document (`{ $set: … }`) is rejected.

Mongo semantics the matcher and sort follow:

- Scalar conditions match array fields when any element matches (`{ tags: 'red' }`),
  dotted paths fan out across arrays of subdocuments (`'links.name'`), numeric
  segments index arrays (`'tags.0'`).
- Bare `RegExp` conditions, `$regex` with `$options`, `$not: /re/`, RegExps in `$in`.
- `ObjectId`s compare by value (an `ObjectId` never equals its hex string, as in Mongo);
  `$gt…$lte` only compare values of the same type.
- Sorts use BSON cross-type order: missing/`null` < numbers < strings < objects <
  arrays < `ObjectId` < booleans < dates — so documents lacking the sort field come
  first when ascending.
- Reads return deep copies that keep prototypes (`ObjectId`, `Date`, class instances),
  so an earlier read never observes a later write.

`aggregate` / `aggregateCursor` do not run pipelines; script them:

```ts
const repo = new InMemoryRepository(Order, {
  onAggregate: (pipeline) => (JSON.stringify(pipeline).includes('$group') ? [{ _id: 'paid', total: 3 }] : []),
});
repo.onAggregate = () => [{ total: 1 }]; // or reassign per test
repo.aggregateCalls; // every pipeline received
```

An unscripted `aggregate` throws instead of silently returning `[]`.

Extra test conveniences: `repo.snapshot()` (isolated clones of all docs),
`repo.size`, and `repo.clear()`. The fake does not emit write-notifier events, run
lifecycle hooks, `populate`, or implement `watch` / `bulkWrite`.

> `@nl-framework/orm` is an optional peer. `InMemoryRepository`'s constructor has
> no ORM runtime dependency; only `createInMemoryRepository` (which reads
> `@Document` metadata) lazily imports the ORM.

## Faking `fetch`

`createFakeFetch(routes)` builds a routing stand-in for `fetch`, for services that
call other HTTP APIs. Routes match in declaration order on `method` (string or list)
and `url` (substring, `RegExp`, or predicate), optionally narrowed by `match(request)`.
**Unmatched calls throw** (listing the known routes) instead of returning a default
200, so a test can never pass against a call it did not describe. Every call is
recorded with a parsed JSON body.

```ts
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { installFakeFetch, restoreFetch, withInstantTimers, type InstalledFakeFetch } from '@nl-framework/testing';

let fake: InstalledFakeFetch;
beforeEach(() => {
  fake = installFakeFetch([
    { method: 'POST', url: '/oauth/token', respond: { json: { access_token: 't' } } },
    { url: /\/projects\/\d+$/, respond: (req) => ({ json: { id: req.url.split('/').pop() } }) },
    { url: '/operations/1', respond: { json: { status: 'queued' } }, times: 2 },
    { url: '/operations/1', respond: { json: { status: 'done' } } },
    { url: '/flaky', throws: new TypeError('fetch failed'), once: true },
  ]);
});
afterEach(() => restoreFetch());

it('sends the token', async () => {
  await withInstantTimers(() => service.createProject('Payments')); // polling loops finish instantly
  const call = fake.matching('/projects', 'POST')[0]!;
  expect(call.header('authorization')).toBe('Bearer t');
  expect(call.body).toEqual({ name: 'Payments' });
  expect(fake.unusedRoutes()).toEqual([]);
});
```

- Responses: `{ status?, statusText?, json?, text?, headers? }` (default `200` with
  `{}`), a `Response` (cloned per call), or a (possibly async) function of the request.
  `throws` rejects instead; `once` / `times: n` serve a route n times then fall through.
- Recorded `FakeFetchRequest`: `method` (upper-cased), `url`, `headers`, case-insensitive
  `header(name)`, `body` (parsed JSON or raw text) and `rawBody`. `Request` inputs and
  `URLSearchParams` / `Blob` / `FormData` bodies are read too.
- `fake.matching(url, method?)`, `fake.lastCall()`, `fake.route()` / `fake.prepend()`,
  `fake.unusedRoutes()`, `fake.clearCalls()`.
- `installFakeFetch` swaps `globalThis.fetch`; `restore()` / `restoreFetch()` always
  reinstate the fetch from before the *first* active fake, so installing twice in one
  test cannot leak a fake into later test files (Bun shares one global). Prefer
  `withFakeFetch(routes, async (fake) => { … })` for a self-restoring scope, or pass
  `createFakeFetch(...).fetch` to code that accepts an injected `fetch`.
- `withInstantTimers(fn)` makes `setTimeout` fire on the next microtask while `fn`
  runs, for retry / polling loops.

## License

Apache-2.0
