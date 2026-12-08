import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  IdleTimeout,
  registerHttpRouteRegistrar,
  SseResponse,
  type HttpApplication,
  type HttpServerHandle,
} from '../src/index';

const ORIGIN = 'http://timeout.local';

@Controller('/t')
class TimeoutController {
  @Get('/plain')
  plain() {
    return { ok: true };
  }

  @Get('/long')
  @IdleTimeout(0)
  long() {
    return { ok: true };
  }

  @Get('/sse')
  sse() {
    return new SseResponse(
      (async function* () {
        yield { data: 'hi' };
      })(),
      { heartbeatMs: 0 },
    );
  }

  @Get('/sse-capped')
  @IdleTimeout(120)
  sseCapped() {
    return new SseResponse(
      (async function* () {
        yield { data: 'hi' };
      })(),
      { heartbeatMs: 0 },
    );
  }
}

@IdleTimeout(30)
@Controller('/slow')
class SlowController {
  @Get('/a')
  a() {
    return 'a';
  }

  @Get('/b')
  @IdleTimeout(5)
  b() {
    return 'b';
  }
}

@Module({ controllers: [TimeoutController, SlowController] })
class TimeoutModule {}

const fakeServer = () => {
  const calls: Array<{ url: string; seconds: number }> = [];
  const server: HttpServerHandle = {
    timeout(request, seconds) {
      calls.push({ url: new URL(request.url).pathname, seconds });
    },
  };
  return { server, calls };
};

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpRouteRegistrars();
});

describe('per-route idle timeout', () => {
  it('calls server.timeout for @IdleTimeout routes only', async () => {
    app = await createHttpApplication(TimeoutModule);
    const { server, calls } = fakeServer();

    await app.handle(new Request(`${ORIGIN}/t/plain`), { server });
    expect(calls).toEqual([]);

    const res = await app.handle(new Request(`${ORIGIN}/t/long`), { server });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ url: '/t/long', seconds: 0 }]);
  });

  it('applies class-level timeouts with method overrides', async () => {
    app = await createHttpApplication(TimeoutModule);
    const { server, calls } = fakeServer();

    await app.handle(new Request(`${ORIGIN}/slow/a`), { server });
    await app.handle(new Request(`${ORIGIN}/slow/b`), { server });
    expect(calls).toEqual([
      { url: '/slow/a', seconds: 30 },
      { url: '/slow/b', seconds: 5 },
    ]);
  });

  it('disables the idle timeout for SSE responses unless the route sets one', async () => {
    app = await createHttpApplication(TimeoutModule);
    const { server, calls } = fakeServer();

    const res = await app.handle(new Request(`${ORIGIN}/t/sse`), { server });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await res.text();
    expect(calls).toEqual([{ url: '/t/sse', seconds: 0 }]);

    calls.length = 0;
    await (await app.handle(new Request(`${ORIGIN}/t/sse-capped`), { server })).text();
    expect(calls).toEqual([{ url: '/t/sse-capped', seconds: 120 }]);
  });

  it('is a no-op without a server and tolerates a throwing server', async () => {
    app = await createHttpApplication(TimeoutModule);
    expect((await app.handle(new Request(`${ORIGIN}/t/long`))).status).toBe(200);

    const throwing: HttpServerHandle = {
      timeout() {
        throw new Error('not this server');
      },
    };
    expect((await app.handle(new Request(`${ORIGIN}/t/long`), { server: throwing })).status).toBe(200);
  });

  it('supports idleTimeout on registrar routes', async () => {
    registerHttpRouteRegistrar(({ registerRoute }) => {
      registerRoute('GET', '/custom/stream', () => 'ok', { idleTimeout: 0 });
    });
    app = await createHttpApplication(TimeoutModule);
    const { server, calls } = fakeServer();
    await app.handle(new Request(`${ORIGIN}/custom/stream`), { server });
    expect(calls).toEqual([{ url: '/custom/stream', seconds: 0 }]);
  });

  it('rejects negative timeouts', () => {
    expect(() => IdleTimeout(-1)).toThrow();
  });

  it('passes the Bun server from listen()', async () => {
    app = await createHttpApplication(TimeoutModule);
    const server = await app.listen(0);
    const seen: number[] = [];
    const original = server.timeout.bind(server);
    (server as { timeout: HttpServerHandle['timeout'] }).timeout = (request, seconds) => {
      seen.push(seconds);
      original(request, seconds);
    };
    const res = await fetch(`http://localhost:${server.port}/t/long`);
    expect(await res.json()).toEqual({ ok: true });
    expect(seen).toEqual([0]);
  });
});
