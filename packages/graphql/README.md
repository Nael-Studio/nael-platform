# @nl-framework/graphql

Code-first GraphQL layer for the Nael Framework with resolver decorators, schema generation, and Apollo Federation support.

## Installation

```bash
bun add @nl-framework/graphql graphql
```

## Highlights

- **Resolver decorators** – annotate queries, mutations, subscriptions, and field resolvers with expressive decorators.
- **Schema tooling** – generate SDL from TypeScript metadata or stitch existing schemas with federation directives.
- **Input sanitization** – arguments decorated with class-validator rules are transformed via `class-transformer` before resolvers execute, rejecting invalid payloads with `BAD_USER_INPUT` errors.
- **Module integration** – register resolvers alongside providers using standard Nael modules.

## Quick start

```ts
import { Module } from '@nl-framework/core';
import { Resolver, Query, Mutation, Args, InputType, Field } from '@nl-framework/graphql';
import { NaelFactory } from '@nl-framework/platform';
import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';

@InputType()
class CreateUserInput {
  @Field()
  @IsEmail()
  email!: string;

  @Field({ nullable: true })
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;
}

@Resolver('User')
class UsersResolver {
  private readonly users = new Map<string, { id: string; email: string; name?: string }>();

  @Query(() => [String])
  users() {
    return Array.from(this.users.values());
  }

  @Mutation(() => String)
  createUser(@Args('input', () => CreateUserInput) input: CreateUserInput) {
    const id = crypto.randomUUID();
    this.users.set(id, { id, email: input.email, name: input.name });
    return id;
  }
}

@Module({
  providers: [UsersResolver],
  resolvers: [UsersResolver],
})
class GraphqlModule {}

const app = await NaelFactory.create(GraphqlModule);
const { graphql } = await app.listen({ http: 4000 });
console.log('GraphQL ready at', graphql?.url ?? 'http://localhost:4000/graphql');
```

## Subscriptions

Declare `@Subscription()` resolvers backed by a pub/sub, served over the
`graphql-transport-ws` protocol on Bun's native WebSockets.

```ts
import { Resolver, Query, Mutation, Subscription, Arg, InMemoryPubSub, createGraphqlApplication } from '@nl-framework/graphql';

const pubsub = new InMemoryPubSub();

@Resolver(() => Order)
class OrderResolver {
  @Mutation(() => Order)
  async createOrder(@Arg('tenantId') tenantId: string): Promise<Order> {
    const order = /* ... */;
    await pubsub.publish('order.created', { tenantId, order });
    return order;
  }

  @Subscription(() => Order, {
    topic: 'order.created',                                   // or `topics: (args, ctx) => string`
    filter: (payload, args, ctx) => payload.tenantId === args.tenantId,
    resolve: (payload) => payload.order,                      // map the payload (identity by default)
  })
  orderCreated(@Arg('tenantId') tenantId: string) {}
}

const app = await createGraphqlApplication(AppModule, {
  pubsub,                     // or register a provider under GRAPHQL_PUBSUB; defaults to in-memory
  subscriptions: true,        // enable the graphql-ws WebSocket transport
  // subscriptions: { path: '/graphql', onConnect: ({ request, resolve }) => authenticate(request) },
});
await app.listen(4000);       // HTTP GraphQL + ws://.../graphql on the same port
```

- **PubSub**: `InMemoryPubSub` (default, bounded per-subscriber queues with
  drop-oldest) or `RedisPubSub` (two ioredis connections, JSON payloads) for
  horizontal scale. Both implement the `PubSub` interface.
- **Injectable pub/sub, no module needed**: when subscriptions are enabled and
  the app declares no `GRAPHQL_PUBSUB` provider, the framework registers one
  `InMemoryPubSub` under `GRAPHQL_PUBSUB` (or the `pubsub` option, when given)
  before providers are built, so services publish with
  `constructor(@Inject(GRAPHQL_PUBSUB) private readonly pubsub: PubSub) {}` and
  reach the same instance the subscriptions listen on. Declare your own
  `{ provide: GRAPHQL_PUBSUB, useValue: new RedisPubSub(...) }` to replace it.
  (Done by `createGraphqlApplication` and `NaelFactory.create`; with
  `createGraphqlApplicationFromContext`, call `registerDefaultGraphqlPubSub`
  from your own `beforeHydrate` hook.)
- **Subscription-only sockets (default)**: only `subscription` operations run
  over the socket. A query or mutation sent over it gets the protocol's
  per-operation `error` message ("Only subscriptions can run over the GraphQL
  WebSocket...") and is never executed; the socket stays open for
  subscriptions. Queries and mutations belong on HTTP, where CORS, body limits
  and HTTP guards apply. Opt out with `subscriptions: { operations: 'all' }`.
- **Guards** run in the subscription's `subscribe` phase — a denied guard closes
  the operation with a GraphQL error, using the same registry as queries/mutations.
- **`onConnect`** runs on `connection_init` (do Better Auth session lookup here);
  return `false` to reject or an object merged into the connection context. It
  receives `{ connectionParams, request, resolve }`; `resolve(token)` reads the
  application container, so auth services can be used from factory options.
  `app.setSubscriptionOnConnect(fn)` sets it after the container is built
  (it wins over the option and applies to new connections immediately).
- **Origin check**: browsers attach cookies to WebSocket handshakes, so by
  default a socket is accepted only when its `Origin` matches the request's
  `Host` (handshakes with no `Origin`, from non-browser clients, are allowed).
  A frontend on another origin must be listed:
  `subscriptions: { allowedOrigins: ['https://app.example.com'] }` (or pass a
  predicate). The framework answers 403 before upgrading a disallowed origin,
  and the socket is closed on open either way.
- **Own Bun server**: `createSubscriptionWsHandlers()` returns `{ websocket,
  handleUpgrade, path, ... }` for a server you run yourself. Call
  `handleUpgrade(request, server)` first in `fetch` and return its result
  unless it is `null` (`undefined` = upgraded, `Response` = refused). In
  platform mode (`NaelFactory`) you do not need this: the platform serves the
  socket on the shared HTTP server.
- **Federation**: subscriptions do **not** federate through the gateway (an Apollo
  limitation) — the gateway rejects subscription operations with a clear
  `SUBSCRIPTIONS_NOT_FEDERATED` error. Connect clients directly to the owning
  subgraph's WebSocket endpoint.

> **Behaviour change (unreleased):** sockets used to run any operation. They now
> refuse queries and mutations unless `subscriptions.operations` is `'all'`.

See `examples/graphql-subscriptions` for a runnable chat feed with an end-to-end
WebSocket test.

## Query limits and production settings

Every operation, over HTTP and WebSocket, is validated against a depth limit
(15 levels) and an alias limit (30 aliased fields). Change or disable them per
application:

```ts
createGraphqlApplication(AppModule, {
  maxDepth: 10,          // `false` disables
  maxAliases: 20,        // `false` disables
  validationRules: [],   // extra graphql-js validation rules
  introspection: false,  // default: NODE_ENV !== 'production'
  includeStacktraceInErrorResponses: false, // default: NODE_ENV !== 'production'
  formatError: (formatted) => formatted,    // mask or rewrite errors
});
```

Introspection and stack traces follow `NODE_ENV`, and Bun does not set it, so
set `NODE_ENV=production` (or the options above) in production. The
`introspection` setting also applies to subscription sockets.

## License

Apache-2.0
