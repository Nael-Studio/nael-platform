import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import type { Server } from 'bun';
import { Module } from '@nl-framework/core';
import { GraphqlMetadataStorage } from '../src/internal/metadata';
import { ObjectType } from '../src/decorators/object-type';
import { Field } from '../src/decorators/field';
import { Resolver, Query } from '../src/decorators/resolver';
import { InMemoryPubSub } from '../src/subscriptions/pubsub';
import {
  GRAPHQL_WS_FORBIDDEN_ORIGIN_CODE,
  isWebSocketOriginAllowed,
} from '../src/subscriptions/ws-transport';
import {
  createGraphqlApplication,
  type GraphqlApplication,
  type GraphqlSubscriptionsOptions,
} from '../src/application';

const request = (headers: Record<string, string>) =>
  new Request('http://api.example.com/graphql', { headers });

describe('isWebSocketOriginAllowed', () => {
  it('allows handshakes without an Origin (non-browser clients)', () => {
    expect(isWebSocketOriginAllowed(request({ host: 'api.example.com' }))).toBe(true);
  });

  it('defaults to same-origin: Origin host must match Host', () => {
    expect(
      isWebSocketOriginAllowed(request({ host: 'api.example.com', origin: 'https://api.example.com' })),
    ).toBe(true);
    expect(
      isWebSocketOriginAllowed(request({ host: 'api.example.com', origin: 'https://evil.example' })),
    ).toBe(false);
    expect(isWebSocketOriginAllowed(request({ host: 'api.example.com', origin: 'null' }))).toBe(false);
  });

  it('honours an explicit allowlist instead of same-origin', () => {
    const allowed = ['https://app.example.com'];
    expect(
      isWebSocketOriginAllowed(
        request({ host: 'api.example.com', origin: 'https://APP.example.com' }),
        allowed,
      ),
    ).toBe(true);
    expect(
      isWebSocketOriginAllowed(request({ host: 'api.example.com', origin: 'https://api.example.com' }), allowed),
    ).toBe(false);
  });

  it('honours a predicate', () => {
    const predicate = (origin: string) => origin.endsWith('.trusted.dev');
    expect(isWebSocketOriginAllowed(request({ origin: 'https://a.trusted.dev' }), predicate)).toBe(true);
    expect(isWebSocketOriginAllowed(request({ origin: 'https://evil.dev' }), predicate)).toBe(false);
  });
});

const buildModule = () => {
  @ObjectType()
  class Ping {
    @Field()
    ok!: boolean;
  }

  @Resolver(() => Ping)
  class PingResolver {
    @Query(() => Ping)
    ping(): Ping {
      return { ok: true };
    }
  }

  @Module({ resolvers: [PingResolver] })
  class PingModule {}

  return PingModule;
};

type SocketOutcome = { opened: boolean; closeCode?: number };

/** Open a raw socket with the given Origin and report whether it stayed open. */
const probe = (url: string, origin: string): Promise<SocketOutcome> =>
  new Promise((resolve) => {
    const socket = new WebSocket(url, {
      headers: { Origin: origin },
      protocols: ['graphql-transport-ws'],
    } as unknown as string[]);
    let opened = false;
    const timer = setTimeout(() => {
      socket.close();
      resolve({ opened });
    }, 300);
    socket.addEventListener('open', () => {
      opened = true;
    });
    socket.addEventListener('close', (event) => {
      clearTimeout(timer);
      resolve({ opened, closeCode: event.code });
    });
  });

describe('GraphQL WebSocket origin enforcement', () => {
  let app: GraphqlApplication | undefined;

  beforeEach(() => {
    GraphqlMetadataStorage.get().clear();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const create = (subscriptions: boolean | GraphqlSubscriptionsOptions = true) =>
    createGraphqlApplication(buildModule(), {
      path: '/graphql',
      pubsub: new InMemoryPubSub(),
      subscriptions,
    });

  it('listen() refuses a cross-site handshake and accepts same-origin', async () => {
    app = await create();
    const { url } = await app.listen(0);
    const port = new URL(url).port;
    const wsUrl = `ws://localhost:${port}/graphql`;

    const foreign = await probe(wsUrl, 'https://evil.example');
    expect(foreign.opened).toBe(false);

    const same = await probe(wsUrl, `http://localhost:${port}`);
    expect(same.opened).toBe(true);
  });

  it('listen() accepts an origin from allowedOrigins', async () => {
    app = await create({ allowedOrigins: ['https://app.example.com'] });
    const { url } = await app.listen(0);
    const wsUrl = `ws://localhost:${new URL(url).port}/graphql`;

    expect((await probe(wsUrl, 'https://app.example.com')).opened).toBe(true);
    expect((await probe(wsUrl, 'https://evil.example')).opened).toBe(false);
  });

  it('closes cross-site sockets even when a caller-owned server upgrades without checking', async () => {
    app = await create();
    const handlers = await app.createSubscriptionWsHandlers();
    const server: Server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req, { data: handlers!.upgradeData(req) })
          ? undefined
          : new Response('upgrade failed', { status: 400 });
      },
      websocket: handlers!.websocket,
    });

    try {
      const outcome = await probe(`ws://localhost:${server.port}/graphql`, 'https://evil.example');
      expect(outcome.closeCode).toBe(GRAPHQL_WS_FORBIDDEN_ORIGIN_CODE);
      expect(handlers!.isOriginAllowed(request({ host: 'x', origin: 'https://evil.example' }))).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});
