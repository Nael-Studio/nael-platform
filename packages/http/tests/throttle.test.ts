import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  clearExceptionFilters,
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  createThrottleGuard,
  Get,
  registerHttpGuard,
  SkipThrottle,
  Throttle,
  type HttpApplication,
  type ThrottleGuardOptions,
} from '../src/index';

const ORIGIN = 'http://rl.local';

@Controller('/api')
class ApiController {
  @Get('/limited')
  @Throttle({ limit: 2, windowMs: 1000 })
  limited() {
    return { ok: true };
  }

  @Get('/other')
  @Throttle({ limit: 5, windowMs: 1000 })
  other() {
    return { ok: true };
  }

  @Get('/open')
  @SkipThrottle()
  open() {
    return { ok: true };
  }
}

@Module({ controllers: [ApiController] })
class ApiModule {}

const reset = () => {
  clearHttpGuards();
  clearHttpInterceptors();
  clearHttpRouteRegistrars();
  clearExceptionFilters();
};

describe('HTTP rate limiting', () => {
  let app: HttpApplication | undefined;
  let clock = 0;

  const boot = async (options: Partial<ThrottleGuardOptions> = {}) => {
    reset();
    clock = 0;
    registerHttpGuard(createThrottleGuard({ now: () => clock, ...options }));
    app = await createHttpApplication(ApiModule);
    return app;
  };

  const hit = (path: string, headers?: Record<string, string>, clientAddress = '10.0.0.1') =>
    app!.handle(new Request(`${ORIGIN}${path}`, { headers }), { clientAddress });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    reset();
  });

  it('allows requests under the limit and blocks over it', async () => {
    await boot();
    expect((await hit('/api/limited')).status).toBe(200);
    expect((await hit('/api/limited')).status).toBe(200);
    const blocked = await hit('/api/limited');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
  });

  it('resets after the window elapses', async () => {
    await boot();
    await hit('/api/limited');
    await hit('/api/limited');
    expect((await hit('/api/limited')).status).toBe(429);
    clock += 1000; // advance into the next fixed window
    expect((await hit('/api/limited')).status).toBe(200);
  });

  it('isolates counts per route', async () => {
    await boot();
    await hit('/api/limited');
    await hit('/api/limited');
    expect((await hit('/api/limited')).status).toBe(429);
    // A different route with its own limit is unaffected.
    expect((await hit('/api/other')).status).toBe(200);
  });

  it('isolates counts per client socket address', async () => {
    await boot();
    await hit('/api/limited', {}, '1.1.1.1');
    await hit('/api/limited', {}, '1.1.1.1');
    expect((await hit('/api/limited', {}, '1.1.1.1')).status).toBe(429);
    // A different client is unaffected.
    expect((await hit('/api/limited', {}, '2.2.2.2')).status).toBe(200);
  });

  it('ignores a client-supplied X-Forwarded-For by default', async () => {
    await boot();
    await hit('/api/limited', { 'x-forwarded-for': '9.9.9.1' });
    await hit('/api/limited', { 'x-forwarded-for': '9.9.9.2' });
    // Rotating the header does not earn a fresh bucket.
    expect((await hit('/api/limited', { 'x-forwarded-for': '9.9.9.3' })).status).toBe(429);
  });

  it('with trustProxy, keys on the address the trusted proxy saw', async () => {
    await boot({ trustProxy: 1 });
    // The proxy (socket 10.0.0.1) appends the real client 3.3.3.3; the client
    // prepended a forged value that must be ignored.
    const via = (forged: string) => ({ 'x-forwarded-for': `${forged}, 3.3.3.3` });
    await hit('/api/limited', via('7.7.7.1'));
    await hit('/api/limited', via('7.7.7.2'));
    expect((await hit('/api/limited', via('7.7.7.3'))).status).toBe(429);
    expect((await hit('/api/limited', { 'x-forwarded-for': '4.4.4.4' })).status).toBe(200);
  });

  it('keys on the real socket address when served by listen()', async () => {
    await boot();
    const server = await app!.listen(0);
    const url = `http://127.0.0.1:${server.port}/api/limited`;
    await fetch(url, { headers: { 'x-forwarded-for': '1.0.0.1' } });
    await fetch(url, { headers: { 'x-forwarded-for': '1.0.0.2' } });
    expect((await fetch(url, { headers: { 'x-forwarded-for': '1.0.0.3' } })).status).toBe(429);
  });

  it('does not let concurrent requests exceed the limit', async () => {
    await boot();
    const results = await Promise.all(Array.from({ length: 10 }, () => hit('/api/limited')));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
  });

  it('honours a custom keyResolver', async () => {
    await boot({ keyResolver: (ctx) => ctx.getRequest().headers.get('x-api-key') ?? 'anon' });
    await hit('/api/limited', { 'x-api-key': 'k1' });
    await hit('/api/limited', { 'x-api-key': 'k1' });
    expect((await hit('/api/limited', { 'x-api-key': 'k1' })).status).toBe(429);
    expect((await hit('/api/limited', { 'x-api-key': 'k2' })).status).toBe(200);
  });

  it('skips throttling for @SkipThrottle routes', async () => {
    await boot({ default: { limit: 1, windowMs: 1000 } });
    for (let i = 0; i < 5; i += 1) {
      expect((await hit('/api/open')).status).toBe(200);
    }
  });

  it('leaves un-throttled routes alone when no default is set', async () => {
    await boot();
    @Controller('/plain')
    class PlainController {
      @Get('/')
      root() {
        return { ok: true };
      }
    }
    @Module({ controllers: [PlainController] })
    class PlainModule {}
    await app?.close();
    app = await createHttpApplication(PlainModule);
    for (let i = 0; i < 10; i += 1) {
      expect((await app.handle(new Request(`${ORIGIN}/plain`))).status).toBe(200);
    }
  });
});
