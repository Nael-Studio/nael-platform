import { afterEach, describe, expect, it } from 'bun:test';
import { createClient, type Client } from 'graphql-ws';
import { Inject, Injectable, Module } from '@nl-framework/core';
import {
  Arg,
  Field,
  GRAPHQL_PUBSUB,
  InMemoryPubSub,
  Mutation,
  ObjectType,
  Query,
  Resolver,
  Subscription,
  type PubSub,
} from '@nl-framework/graphql';
import { NaelFactory, type NaelApplication } from '../src/index';

/**
 * Platform mode serves the GraphQL subscription socket on the shared HTTP
 * server by itself: no `createSubscriptionWsHandlers`, `reload` or pub/sub
 * module in the app.
 */

@Injectable()
class SessionStore {
  readonly tokens = new Set(['good-token']);
}

@Injectable()
class ChatService {
  constructor(@Inject(GRAPHQL_PUBSUB) readonly pubsub: PubSub) {}

  async send(room: string, text: string) {
    const message = { room, text };
    await this.pubsub.publish(`chat.${room}`, message);
    return message;
  }
}

@ObjectType()
class ChatMessage {
  @Field()
  room!: string;
  @Field()
  text!: string;
}

@Resolver(() => ChatMessage)
class ChatResolver {
  constructor(private readonly chat: ChatService) {}

  @Query(() => String)
  hello(): string {
    return 'world';
  }

  @Mutation(() => ChatMessage)
  send(@Arg('room') room: string, @Arg('text') text: string) {
    return this.chat.send(room, text);
  }

  @Subscription(() => ChatMessage, {
    topics: (args: { room: string }) => `chat.${args.room}`,
  })
  messageSent(@Arg('room') _room: string) {}
}

@Module({ providers: [SessionStore, ChatService], resolvers: [ChatResolver] })
class ChatModule {}

let app: NaelApplication | undefined;
let clients: Client[] = [];

afterEach(async () => {
  for (const client of clients) {
    await client.dispose();
  }
  clients = [];
  await app?.close();
  app = undefined;
});

const wsUrl = (port: number) => `ws://localhost:${port}/graphql`;

const connect = (port: number, connectionParams?: Record<string, unknown>) => {
  const client = createClient({ url: wsUrl(port), lazy: false, retryAttempts: 0, connectionParams });
  clients.push(client);
  return client;
};

/** Subscribe and resolve with the first `messageSent` payload. */
const firstMessage = (client: Client, room: string) =>
  new Promise<{ room: string; text: string }>((resolve, reject) => {
    client.subscribe(
      {
        query: 'subscription($room: String!) { messageSent(room: $room) { room text } }',
        variables: { room },
      },
      {
        next: (result: any) =>
          result.errors ? reject(new Error(result.errors[0].message)) : resolve(result.data.messageSent),
        error: (error) => reject(error instanceof Error ? error : new Error(JSON.stringify(error))),
        complete: () => {},
      },
    );
  });

/** Run one operation over the socket; resolve with its data or its error messages. */
const runOnce = (client: Client, query: string) =>
  new Promise<{ data?: unknown; errors?: string[] }>((resolve) => {
    client.subscribe(
      { query },
      {
        next: (result: any) => resolve({ data: result.data, errors: result.errors?.map((e: any) => e.message) }),
        error: (error: any) =>
          resolve({
            errors: (Array.isArray(error) ? error : [error]).map((e: any) =>
              typeof e?.code === 'number' ? `closed ${e.code} ${e.reason}` : (e.message ?? String(e)),
            ),
          }),
        complete: () => {},
      },
    );
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe('NaelFactory GraphQL subscriptions', () => {
  it('serves subscriptions on the HTTP server and injects a default pub/sub', async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: true } });
    const { http } = await app.listen({ http: 0 });
    const port = http!.port!;

    // The auto-registered pub/sub is the one services inject.
    const injected = await app.get<PubSub>(GRAPHQL_PUBSUB);
    expect(injected).toBeInstanceOf(InMemoryPubSub);
    expect((await app.get(ChatService)).pubsub).toBe(injected);

    const received = firstMessage(connect(port), 'general');
    await settle();

    // Publish through a mutation over plain HTTP: the service's pub/sub is the
    // same one the subscription listens on.
    const response = await fetch(`http://localhost:${port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'mutation { send(room: "general", text: "hi") { text } }' }),
    });
    expect(response.status).toBe(200);

    expect(await received).toEqual({ room: 'general', text: 'hi' });

    // Ordinary HTTP routes still go through the HTTP pipeline.
    const query = await fetch(`http://localhost:${port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ hello }' }),
    });
    expect(await query.json()).toEqual({ data: { hello: 'world' } });
  });

  it('refuses queries over the socket by default', async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: true } });
    const { http } = await app.listen({ http: 0 });
    const outcome = await runOnce(connect(http!.port!), '{ hello }');
    expect(outcome.data).toBeUndefined();
    expect(outcome.errors?.join(' ')).toMatch(/Only subscriptions/);
  });

  it("runs queries over the socket with operations: 'all'", async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: { operations: 'all' } } });
    const { http } = await app.listen({ http: 0 });
    const outcome = await runOnce(connect(http!.port!), '{ hello }');
    expect(outcome).toEqual({ data: { hello: 'world' }, errors: undefined });
  });

  it('rejects a cross-origin upgrade with 403 before upgrading', async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: true } });
    const { http } = await app.listen({ http: 0 });
    const port = http!.port!;

    const handshake = (origin: string) =>
      fetch(`http://localhost:${port}/graphql`, {
        headers: {
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'sec-websocket-protocol': 'graphql-transport-ws',
          origin,
        },
      });

    const refused = await handshake('https://evil.example');
    expect(refused.status).toBe(403);

    // The socket never opens from that origin.
    const outcome = await new Promise<string>((resolve) => {
      const socket = new WebSocket(wsUrl(port), {
        headers: { origin: 'https://evil.example' },
        protocols: ['graphql-transport-ws'],
      } as unknown as string[]);
      socket.onopen = () => resolve('open');
      socket.onerror = () => resolve('error');
      socket.onclose = () => resolve('closed');
    });
    expect(outcome).not.toBe('open');
  });

  it('honours allowedOrigins for browser origins', async () => {
    app = await NaelFactory.create(ChatModule, {
      graphql: { subscriptions: { allowedOrigins: ['https://app.example.com'] } },
    });
    const { http } = await app.listen({ http: 0 });
    const opened = await new Promise<boolean>((resolve) => {
      const socket = new WebSocket(wsUrl(http!.port!), {
        headers: { origin: 'https://app.example.com' },
        protocols: ['graphql-transport-ws'],
      } as unknown as string[]);
      socket.onopen = () => {
        socket.close();
        resolve(true);
      };
      socket.onerror = () => resolve(false);
    });
    expect(opened).toBe(true);
  });

  it('authenticates in onConnect using providers resolved from the container', async () => {
    app = await NaelFactory.create(ChatModule, {
      graphql: {
        subscriptions: {
          onConnect: async ({ connectionParams, resolve }) => {
            const sessions = await resolve(SessionStore);
            return sessions.tokens.has(String(connectionParams?.token)) ? { viewer: 'ok' } : false;
          },
        },
      },
    });
    const { http } = await app.listen({ http: 0 });
    const port = http!.port!;

    const rejected = await runOnce(connect(port, { token: 'bad' }), 'subscription { messageSent(room: "x") { text } }');
    expect(rejected.errors?.join(' ')).toBe('closed 4403 Forbidden');

    const received = firstMessage(connect(port, { token: 'good-token' }), 'auth');
    await settle();
    await (await app.get(ChatService)).send('auth', 'secret');
    expect(await received).toEqual({ room: 'auth', text: 'secret' });
  });

  it('setSubscriptionOnConnect applies after listen()', async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: true } });
    const { http } = await app.listen({ http: 0 });
    app.getGraphqlApplication()!.setSubscriptionOnConnect(() => false);

    const outcome = await runOnce(connect(http!.port!), 'subscription { messageSent(room: "x") { text } }');
    expect(outcome.errors?.join(' ')).toBe('closed 4403 Forbidden');
  });

  it('keeps working when the app reloads the server with its own fetch', async () => {
    app = await NaelFactory.create(ChatModule, { graphql: { subscriptions: true } });
    const { http } = await app.listen({ http: 0 });
    const server = http!;
    const httpApp = app.getHttpApplication()!;
    const platform = app;
    let customHits = 0;

    server.reload({
      fetch: (request: Request, srv: typeof server) => {
        const upgrade = platform.handleUpgrade(request, srv);
        if (upgrade !== null) {
          return upgrade;
        }
        customHits += 1;
        return httpApp.handle(request, { clientAddress: srv.requestIP(request)?.address });
      },
    } as Parameters<typeof server.reload>[0]);

    const received = firstMessage(connect(server.port!), 'custom');
    await settle();
    await (await app.get(ChatService)).send('custom', 'still here');
    expect(await received).toEqual({ room: 'custom', text: 'still here' });

    const health = await fetch(`http://localhost:${server.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ hello }' }),
    });
    expect(health.status).toBe(200);
    expect(customHits).toBeGreaterThan(0);
  });

  it('uses a GRAPHQL_PUBSUB provider declared by the app instead of the default', async () => {
    const own = new InMemoryPubSub();

    @Module({
      imports: [ChatModule],
      providers: [{ provide: GRAPHQL_PUBSUB, useValue: own }],
    })
    class AppModule {}

    app = await NaelFactory.create(AppModule, { graphql: { subscriptions: true } });
    expect(await app.get<PubSub>(GRAPHQL_PUBSUB)).toBe(own);
  });

  it('does not mount a socket or register a pub/sub when subscriptions are off', async () => {
    @Resolver()
    class PlainResolver {
      @Query(() => String)
      plain(): string {
        return 'ok';
      }
    }

    @Module({ resolvers: [PlainResolver] })
    class PlainModule {}

    app = await NaelFactory.create(PlainModule);
    await expect(app.get(GRAPHQL_PUBSUB)).rejects.toThrow(/not found/);
    const { http } = await app.listen({ http: 0 });
    const request = new Request(`http://localhost:${http!.port}/graphql`, {
      headers: { upgrade: 'websocket' },
    });
    expect(app.handleUpgrade(request, http!)).toBeNull();
  });
});
