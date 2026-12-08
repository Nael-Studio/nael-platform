# @nl-framework/platform

Platform adapters and bootstrap utilities that host Nael Framework modules for HTTP, GraphQL, and microservice workloads.

## Installation

```bash
bun add @nl-framework/platform
```

## Highlights

- **Unified bootstrap** – launch HTTP servers, GraphQL gateways, and microservices with a consistent API surface.
- **Testing harness** – spin up lightweight application instances for integration or contract testing.
- **Adapter interfaces** – plug in custom transports (Fastify, Express, Dapr, etc.) without changing controller logic.

## Quick start

```ts
import { NaelFactory } from '@nl-framework/platform';
import { AppModule } from './app.module';

const application = await NaelFactory.create(AppModule, {
  http: {
    port: 3000,
  },
  graphql: {
    path: '/api/graphql',
  },
});

const { http, graphql } = await application.listen({ http: 3000 });

console.log('HTTP server running on port', http?.port);
console.log('GraphQL mounted at', graphql?.url);
```

To shut everything down gracefully later on:

```ts
await application.close();
```

## GraphQL subscriptions

With `graphql.subscriptions` enabled, `listen()` serves the `graphql-transport-ws`
WebSocket on the shared HTTP server at the GraphQL path: no WebSocket code in
the app. Upgrades from a disallowed `Origin` get 403 before the upgrade
(same-origin by default; list browser origins in `allowedOrigins`), only
subscription operations run over the socket (queries and mutations get a
per-operation error; set `operations: 'all'` to allow them), and a
`GRAPHQL_PUBSUB` pub/sub is registered for services to inject unless the app
declares one.

```ts
import { Inject, Injectable } from '@nl-framework/core';
import { GRAPHQL_PUBSUB, type PubSub } from '@nl-framework/graphql';
import { BetterAuthService } from '@nl-framework/auth';

@Injectable()
class OrderEvents {
  constructor(@Inject(GRAPHQL_PUBSUB) private readonly pubsub: PubSub) {}
  created(order: Order) {
    return this.pubsub.publish('order.created', order);
  }
}

const app = await NaelFactory.create(AppModule, {
  graphql: {
    subscriptions: {
      allowedOrigins: ['https://app.example.com'],
      // `resolve` reads the application container, so auth can live here.
      onConnect: async ({ request, resolve }) => {
        const auth = await resolve(BetterAuthService);
        const session = await auth.getSessionOrNull(request);
        return session ? { user: session.user } : false;
      },
    },
  },
});
await app.listen({ http: 4000 }); // ws://localhost:4000/graphql
```

`onConnect` can also be set after the container is built with
`app.getGraphqlApplication()?.setSubscriptionOnConnect(fn)` (before or after
`listen()`; it applies to new connections).

**Replacing the server's `fetch`.** If you call `http.reload({ fetch })` with
your own handler, the WebSocket handler stays installed, but your `fetch` must
hand upgrades over first:

```ts
const { http } = await app.listen({ http: 4000 });
http!.reload({
  fetch: (request, server) => {
    const upgrade = app.handleUpgrade(request, server);
    if (upgrade !== null) return upgrade; // undefined = upgraded, Response = refused
    return app.getHttpApplication()!.handle(request, {
      clientAddress: server.requestIP(request)?.address,
    });
  },
});
```

## API surface

- `NaelFactory.create(Module, options)` – boots the dependency graph and returns a `NaelApplication` facade.
- `NaelApplication.listen(options)` – starts HTTP, GraphQL, and federation gateway servers and returns active handles. Mounts the GraphQL subscription WebSocket on the HTTP server when `graphql.subscriptions` is set.
- `NaelApplication.handleUpgrade(request, server)` – upgrade a GraphQL WebSocket request from a custom `fetch` (returns `null` for other requests).
- `NaelApplication.getHttpApplication()` / `getGraphqlApplication()` / `getGatewayApplication()` – access the underlying adapters when you need lower-level control.
- `NaelApplication.get(token)` / `getConfig()` / `getLogger()` – resolve services from the shared application context.
- Types such as `NaelFactoryOptions`, `NaelListenOptions`, and `NaelListenResults` document the available configuration hooks.

## Compatibility

| Runtime | Minimum version | Notes |
|---------|-----------------|-------|
| Bun     | 1.1.22          | Primary runtime. CI, CLI scaffolding, and docs target Bun 1.1.22+. |
| Node.js | 20 (experimental) | HTTP adapters run on Node, but Bun remains the recommended build/test environment. |

## License

Apache-2.0
