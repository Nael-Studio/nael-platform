import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { UseGuards } from '@nl-framework/core';
import { EventPattern, MessagePattern } from '../src/decorators/patterns';
import { createMicroserviceRouteRegistrar } from '../src/http/route-registrar';
import { clearMicroserviceGuards } from '../src/guards/registry';
import { extractMetadata, type RequestContextLike } from '../src/http/request';

type RouteHandler = (context: RequestContextLike) => unknown | Promise<unknown>;

const events: unknown[] = [];

const denyGuard = () => false;

class OrdersController {
  @MessagePattern('orders.get')
  getOrder(payload: { id: number }) {
    return { id: payload.id, total: 42 };
  }

  @EventPattern('order.created')
  onCreated(payload: unknown) {
    events.push(payload);
  }

  @EventPattern('order.blocked')
  @UseGuards(denyGuard)
  onBlocked() {
    events.push('should-not-run');
  }
}

/** Minimal stand-in for the HTTP route registration API. */
const fakeApi = () => {
  const routes = new Map<string, RouteHandler>();
  const noop = () => {};
  const logger = { info: noop, debug: noop, warn: noop, error: noop } as never;
  return {
    routes,
    api: {
      logger,
      registerRoute: (method: string, path: string, handler: RouteHandler) => {
        routes.set(`${method} ${path}`, handler);
      },
      resolve: async <T>(token: unknown): Promise<T> => new (token as new () => T)(),
    },
  };
};

const TOKEN = 'test-app-token';

const ctx = (
  body: unknown,
  headers: Record<string, string> = { 'dapr-api-token': TOKEN },
): RequestContextLike => ({
  request: new Request('http://svc.local/route', { headers }),
  body,
});

describe('createMicroserviceRouteRegistrar', () => {
  let routes: Map<string, RouteHandler>;

  beforeEach(async () => {
    events.length = 0;
    clearMicroserviceGuards();
    const { routes: r, api } = fakeApi();
    routes = r;
    const registrar = createMicroserviceRouteRegistrar({
      controllers: [OrdersController],
      pubsubName: 'pubsub',
      appApiToken: TOKEN,
    });
    await registrar(api as never);
  });

  afterEach(() => clearMicroserviceGuards());

  it('serves GET /dapr/subscribe with one entry per event handler', async () => {
    const handler = routes.get('GET /dapr/subscribe');
    expect(handler).toBeDefined();
    const subscriptions = await handler!(ctx(undefined));
    expect(subscriptions).toEqual([
      { pubsubname: 'pubsub', topic: 'order.created', route: '/_nl/msg/order.created' },
      { pubsubname: 'pubsub', topic: 'order.blocked', route: '/_nl/msg/order.blocked' },
    ]);
  });

  it('registers a POST invocation route per message pattern that returns the result', async () => {
    const handler = routes.get('POST /_nl/msg/orders.get');
    expect(handler).toBeDefined();
    const result = await handler!(ctx({ id: 5 }));
    expect(result).toEqual({ id: 5, total: 42 });
  });

  it('delivers a CloudEvent to an event handler and returns SUCCESS', async () => {
    const handler = routes.get('POST /_nl/msg/order.created');
    // Dapr wraps the payload in a CloudEvent envelope.
    const result = await handler!(ctx({ data: { orderId: 9 }, type: 'com.dapr.event' }));
    expect(result).toEqual({ status: 'SUCCESS' });
    expect(events).toEqual([{ orderId: 9 }]);
  });

  it('returns DROP for a guard-denied event without running the handler', async () => {
    const handler = routes.get('POST /_nl/msg/order.blocked');
    const result = await handler!(ctx({ data: {} }));
    expect(result).toEqual({ status: 'DROP' });
    expect(events).not.toContain('should-not-run');
  });

  it('rejects invocations without the sidecar token', async () => {
    const handler = routes.get('POST /_nl/msg/orders.get');
    const missing = (await handler!(ctx({ id: 5 }, {}))) as Response;
    expect(missing).toBeInstanceOf(Response);
    expect(missing.status).toBe(401);
    const wrong = (await handler!(ctx({ id: 5 }, { 'dapr-api-token': 'nope' }))) as Response;
    expect(wrong.status).toBe(401);
    const sameLength = 'x'.repeat(TOKEN.length);
    const forged = (await handler!(ctx({ id: 5 }, { 'dapr-api-token': sameLength }))) as Response;
    expect(forged.status).toBe(401);
  });

  it('rejects events without the sidecar token and does not run the handler', async () => {
    const handler = routes.get('POST /_nl/msg/order.created');
    const result = (await handler!(ctx({ data: { orderId: 1 } }, {}))) as Response;
    expect(result.status).toBe(401);
    expect(events).toEqual([]);
  });

  it('rejects the subscription document without the sidecar token', async () => {
    const handler = routes.get('GET /dapr/subscribe');
    const result = (await handler!(ctx(undefined, {}))) as Response;
    expect(result.status).toBe(401);
  });
});

describe('createMicroserviceRouteRegistrar token configuration', () => {
  const original = process.env.APP_API_TOKEN;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.APP_API_TOKEN;
    } else {
      process.env.APP_API_TOKEN = original;
    }
  });

  it('refuses to register routes with no token configured', async () => {
    delete process.env.APP_API_TOKEN;
    const { api } = fakeApi();
    const registrar = createMicroserviceRouteRegistrar({
      controllers: [OrdersController],
      pubsubName: 'pubsub',
    });
    await expect(registrar(api as never)).rejects.toThrow(/APP_API_TOKEN/);
  });

  it('reads the token from APP_API_TOKEN', async () => {
    process.env.APP_API_TOKEN = 'from-env';
    const { routes, api } = fakeApi();
    await createMicroserviceRouteRegistrar({ controllers: [OrdersController], pubsubName: 'pubsub' })(
      api as never,
    );
    const handler = routes.get('POST /_nl/msg/orders.get')!;
    expect(await handler(ctx({ id: 1 }, { 'dapr-api-token': 'from-env' }))).toEqual({ id: 1, total: 42 });
    expect(((await handler(ctx({ id: 1 }, {}))) as Response).status).toBe(401);
  });

  it('serves without a token only when allowUnauthenticated is set', async () => {
    delete process.env.APP_API_TOKEN;
    const { routes, api } = fakeApi();
    await createMicroserviceRouteRegistrar({
      controllers: [OrdersController],
      pubsubName: 'pubsub',
      allowUnauthenticated: true,
    })(api as never);
    const handler = routes.get('POST /_nl/msg/orders.get')!;
    expect(await handler(ctx({ id: 2 }, {}))).toEqual({ id: 2, total: 42 });
  });
});

describe('extractMetadata', () => {
  it('keeps dapr-* headers but never exposes the API token to handlers', () => {
    const metadata = extractMetadata(
      new Headers({ 'dapr-api-token': 'secret', 'dapr-caller-app-id': 'billing', other: 'x' }),
    );
    expect(metadata).toEqual({ 'dapr-caller-app-id': 'billing' });
  });
});
