import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { createClient, type Client } from 'graphql-ws';
import type { Server } from 'bun';
import { Inject, Injectable, Module } from '@nl-framework/core';
import { GraphqlMetadataStorage } from '../src/internal/metadata';
import { ObjectType } from '../src/decorators/object-type';
import { Field } from '../src/decorators/field';
import { Resolver, Query, Mutation, Arg } from '../src/decorators/resolver';
import { Subscription } from '../src/decorators/subscription';
import { InMemoryPubSub, type PubSub } from '../src/subscriptions/pubsub';
import { GRAPHQL_PUBSUB } from '../src/constants';
import {
  GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE,
  refuseNonSubscriptionOperation,
} from '../src/subscriptions/ws-transport';
import {
  createGraphqlApplication,
  type GraphqlApplication,
  type GraphqlServerOptions,
} from '../src/application';

describe('refuseNonSubscriptionOperation', () => {
  it('lets subscriptions through', () => {
    expect(refuseNonSubscriptionOperation({ query: 'subscription { a }' })).toBeUndefined();
    expect(
      refuseNonSubscriptionOperation({
        query: 'query Q { a } subscription S { b }',
        operationName: 'S',
      }),
    ).toBeUndefined();
  });

  it('refuses queries, mutations and ambiguous or unparsable documents', () => {
    const message = (payload: { query?: unknown; operationName?: unknown }) =>
      refuseNonSubscriptionOperation(payload)?.[0]?.message;
    expect(message({ query: '{ a }' })).toBe(GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE);
    expect(message({ query: 'mutation { a }' })).toBe(GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE);
    expect(message({ query: 'query Q { a } subscription S { b }', operationName: 'Q' })).toBe(
      GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE,
    );
    // Two operations and no name: graphql-ws could not pick one either.
    expect(message({ query: 'query Q { a } subscription S { b }' })).toBe(
      GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE,
    );
    expect(message({ query: '{ ' })).toMatch(/Syntax Error/);
  });
});

let mutationRuns = 0;

const buildModule = () => {
  @ObjectType()
  class Note {
    @Field()
    text!: string;
  }

  @Injectable()
  class NoteService {
    constructor(@Inject(GRAPHQL_PUBSUB) readonly pubsub: PubSub) {}

    publish(text: string) {
      return this.pubsub.publish('notes', { text });
    }
  }

  @Resolver(() => Note)
  class NoteResolver {
    @Query(() => String)
    hello(): string {
      return 'world';
    }

    @Mutation(() => Boolean)
    touch(): boolean {
      mutationRuns += 1;
      return true;
    }

    @Subscription(() => Note, { topics: 'notes' })
    noteAdded() {}
  }

  @Module({ providers: [NoteService], resolvers: [NoteResolver] })
  class NoteModule {}

  return { NoteModule, NoteService };
};

type Outcome = { data?: unknown; errors?: string[] };

const runOnce = (client: Client, query: string) =>
  new Promise<Outcome>((resolve) => {
    client.subscribe(
      { query },
      {
        next: (result: any) =>
          resolve({ data: result.data, errors: result.errors?.map((e: any) => e.message) }),
        error: (error: any) =>
          resolve({
            errors: (Array.isArray(error) ? error : [error]).map((e: any) => e.message ?? String(e)),
          }),
        complete: () => {},
      },
    );
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe('subscription-only sockets', () => {
  let app: GraphqlApplication | undefined;
  let clients: Client[] = [];
  let server: Server | undefined;

  beforeEach(() => {
    GraphqlMetadataStorage.get().clear();
    mutationRuns = 0;
  });

  afterEach(async () => {
    for (const client of clients) await client.dispose();
    clients = [];
    server?.stop(true);
    server = undefined;
    await app?.close();
    app = undefined;
  });

  const startStandalone = async (subscriptions: GraphqlServerOptions['subscriptions']) => {
    const { NoteModule, NoteService } = buildModule();
    app = await createGraphqlApplication(NoteModule, { path: '/graphql', subscriptions });
    const port = Number(new URL((await app.listen(0)).url).port);
    const client = createClient({ url: `ws://localhost:${port}/graphql`, lazy: false, retryAttempts: 0 });
    clients.push(client);
    return { client, service: await app.get(NoteService) };
  };

  it('refuses queries and mutations by default without executing them', async () => {
    const { client } = await startStandalone(true);

    const query = await runOnce(client, '{ hello }');
    expect(query).toEqual({ errors: [GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE] });

    const mutation = await runOnce(client, 'mutation { touch }');
    expect(mutation).toEqual({ errors: [GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE] });
    expect(mutationRuns).toBe(0);
  });

  it('keeps the socket usable for subscriptions after a refusal', async () => {
    const { client, service } = await startStandalone(true);
    await runOnce(client, '{ hello }');

    const received = runOnce(client, 'subscription { noteAdded { text } }');
    await settle();
    await service.publish('after refusal');
    expect(await received).toEqual({ data: { noteAdded: { text: 'after refusal' } }, errors: undefined });
  });

  it("runs any operation with operations: 'all'", async () => {
    const { client } = await startStandalone({ operations: 'all' });
    expect(await runOnce(client, '{ hello }')).toEqual({ data: { hello: 'world' }, errors: undefined });
    expect(await runOnce(client, 'mutation { touch }')).toEqual({
      data: { touch: true },
      errors: undefined,
    });
    expect(mutationRuns).toBe(1);
  });

  it('applies to createSubscriptionWsHandlers on a caller-owned server too', async () => {
    const { NoteModule } = buildModule();
    app = await createGraphqlApplication(NoteModule, { path: '/graphql', subscriptions: true });
    const handlers = (await app.createSubscriptionWsHandlers())!;

    server = Bun.serve({
      port: 0,
      fetch(request, srv) {
        const upgrade = handlers.handleUpgrade(request, srv);
        if (upgrade !== null) return upgrade;
        return new Response('not found', { status: 404 });
      },
      websocket: handlers.websocket,
    } as Parameters<typeof Bun.serve>[0]);

    const client = createClient({
      url: `ws://localhost:${server.port}/graphql`,
      lazy: false,
      retryAttempts: 0,
    });
    clients.push(client);
    expect(await runOnce(client, '{ hello }')).toEqual({
      errors: [GRAPHQL_WS_SUBSCRIPTION_ONLY_MESSAGE],
    });

    // handleUpgrade leaves other requests alone and refuses foreign origins.
    const plain = new Request(`http://localhost:${server.port}/graphql`);
    expect(handlers.handleUpgrade(plain, server)).toBeNull();
    const foreign = new Request(`http://localhost:${server.port}/graphql`, {
      headers: { upgrade: 'websocket', origin: 'https://evil.example', host: `localhost:${server.port}` },
    });
    expect(handlers.handleUpgrade(foreign, server)?.status).toBe(403);
  });
});

describe('default GRAPHQL_PUBSUB provider', () => {
  let app: GraphqlApplication | undefined;

  beforeEach(() => GraphqlMetadataStorage.get().clear());
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('registers one in-memory pub/sub that services inject when subscriptions are on', async () => {
    const { NoteModule, NoteService } = buildModule();
    app = await createGraphqlApplication(NoteModule, { subscriptions: true });
    const injected = await app.get<PubSub>(GRAPHQL_PUBSUB);
    expect(injected).toBeInstanceOf(InMemoryPubSub);
    expect((await app.get(NoteService)).pubsub).toBe(injected);
  });

  it('registers the pubsub option under GRAPHQL_PUBSUB', async () => {
    const { NoteModule, NoteService } = buildModule();
    const own = new InMemoryPubSub();
    app = await createGraphqlApplication(NoteModule, { subscriptions: true, pubsub: own });
    expect((await app.get(NoteService)).pubsub).toBe(own);
  });

  it('leaves an app-declared provider alone', async () => {
    const { NoteModule, NoteService } = buildModule();
    const own = new InMemoryPubSub();

    @Module({ imports: [NoteModule], providers: [{ provide: GRAPHQL_PUBSUB, useValue: own }] })
    class AppModule {}

    app = await createGraphqlApplication(AppModule, { subscriptions: true });
    expect((await app.get(NoteService)).pubsub).toBe(own);
  });
});
