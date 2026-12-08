import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  clearHttpRouteRegistrars,
  Cors,
  createHttpApplication,
  Get,
  Post,
  registerHttpRouteRegistrar,
  type CorsOptions,
  type HttpApplication,
} from '../src/index';

const ORIGIN = 'http://api.local';
const PORTAL = 'https://portal.example.com';
const EXT = 'https://acme.gallerycdn.vsassets.io';

const extensionCors: CorsOptions = {
  origin: [/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.vsassets\.io$/, 'null'],
  credentials: false,
  methods: ['GET', 'POST', 'OPTIONS'],
  headers: ['content-type', 'authorization', 'x-ado-user-token'],
  maxAge: 86400,
};

@Cors(extensionCors)
@Controller('/ext')
class ExtensionController {
  @Get('/items')
  items() {
    return { ok: true };
  }

  @Post('/items')
  create() {
    return { created: true };
  }

  @Get('/shared')
  @Cors([extensionCors, 'global'])
  shared() {
    return { shared: true };
  }

  @Get('/closed')
  @Cors(false)
  closed() {
    return { closed: true };
  }
}

@Controller('/app')
class AppController {
  @Get('/me')
  me() {
    return { me: true };
  }

  @Get('/fn')
  @Cors({ origin: (origin) => origin.endsWith('.partner.test'), credentials: false })
  fn() {
    return { fn: true };
  }
}

@Module({ controllers: [ExtensionController, AppController] })
class CorsModule {}

let app: HttpApplication | undefined;

const boot = async () => {
  app = await createHttpApplication(CorsModule, {
    cors: { origin: [PORTAL], credentials: true, methods: ['GET', 'POST'] },
  });
  return app;
};

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpRouteRegistrars();
});

const get = (path: string, origin?: string) =>
  app!.handle(new Request(`${ORIGIN}${path}`, { headers: origin ? { origin } : {} }));

const preflight = (path: string, origin: string, method = 'POST') =>
  app!.handle(
    new Request(`${ORIGIN}${path}`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': method,
        'access-control-request-headers': 'content-type',
      },
    }),
  );

describe('@Cors per-route policy', () => {
  it('applies the route policy without credentials, ignoring the global one', async () => {
    await boot();
    const res = await get('/ext/items', EXT);
    expect(res.headers.get('access-control-allow-origin')).toBe(EXT);
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('vary')).toContain('Origin');

    // The global (credentialed) origin gets nothing on the extension routes.
    const portal = await get('/ext/items', PORTAL);
    expect(portal.headers.get('access-control-allow-origin')).toBeNull();
    expect(portal.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it("allows the sandboxed 'null' origin when listed", async () => {
    await boot();
    const res = await get('/ext/items', 'null');
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
  });

  it('answers preflights for route-policy paths from the route policy', async () => {
    await boot();
    const res = await preflight('/ext/items', EXT);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(EXT);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type, authorization, x-ado-user-token');
    expect(res.headers.get('access-control-max-age')).toBe('86400');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('does not let the global policy answer a preflight for a route-policy path', async () => {
    await boot();
    const res = await preflight('/ext/items', PORTAL);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.status).not.toBe(204);
  });

  it("falls back to the global policy with 'global'", async () => {
    await boot();
    const ext = await get('/ext/shared', EXT);
    expect(ext.headers.get('access-control-allow-origin')).toBe(EXT);
    expect(ext.headers.get('access-control-allow-credentials')).toBeNull();

    const portal = await get('/ext/shared', PORTAL);
    expect(portal.headers.get('access-control-allow-origin')).toBe(PORTAL);
    expect(portal.headers.get('access-control-allow-credentials')).toBe('true');

    const pf = await preflight('/ext/shared', PORTAL, 'GET');
    expect(pf.status).toBe(204);
    expect(pf.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('sends no CORS headers with @Cors(false)', async () => {
    await boot();
    expect((await get('/ext/closed', PORTAL)).headers.get('access-control-allow-origin')).toBeNull();
    expect((await get('/ext/closed', EXT)).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('accepts a function origin on a method', async () => {
    await boot();
    const ok = await get('/app/fn', 'https://a.partner.test');
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://a.partner.test');
    expect((await get('/app/fn', PORTAL)).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('leaves other routes on the global policy', async () => {
    await boot();
    const res = await get('/app/me', PORTAL);
    expect(res.headers.get('access-control-allow-origin')).toBe(PORTAL);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect((await get('/app/me', EXT)).headers.get('access-control-allow-origin')).toBeNull();
    expect((await preflight('/app/me', PORTAL)).status).toBe(204);
  });

  it('works without a global policy', async () => {
    app = await createHttpApplication(CorsModule);
    expect((await get('/ext/items', EXT)).headers.get('access-control-allow-origin')).toBe(EXT);
    expect((await preflight('/ext/items', EXT)).status).toBe(204);
    expect((await get('/app/me', PORTAL)).headers.get('access-control-allow-origin')).toBeNull();
  });

  it('supports cors on registrar routes', async () => {
    registerHttpRouteRegistrar(({ registerRoute }) => {
      registerRoute('GET', '/hooked', () => ({ ok: true }), { cors: extensionCors });
    });
    await boot();
    expect((await get('/hooked', EXT)).headers.get('access-control-allow-origin')).toBe(EXT);
    expect((await get('/hooked', PORTAL)).headers.get('access-control-allow-origin')).toBeNull();
  });

  it("refuses origin '*' with credentials", () => {
    expect(() => Cors({ origin: '*', credentials: true })).toThrow(/credentials/);
    expect(() => Cors([{ origin: '*', credentials: true }])).toThrow(/credentials/);
  });
});
