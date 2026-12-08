import { afterEach, describe, expect, it } from 'bun:test';
import { Module } from '@nl-framework/core';
import {
  clearHttpRouteRegistrars,
  createHttpApplication,
  listHttpRouteRegistrars,
  type HttpApplication,
  type HttpRouteRegistrationApi,
} from '@nl-framework/http';
import { Logger } from '@nl-framework/logger';
import { DEVTOOLS_OPTIONS } from '../src/constants';
import { NaelDevtoolsModule } from '../src/module';
import type { NaelDevtoolsOptions } from '../src/interfaces/options';
import { DevtoolsBus, getDevtoolsBus, isRequestSampled } from '../src/instrumentation';
import { ensureDevtoolsIntegration, resetDevtoolsIntegrationForTests } from '../src/http/registrar';
import { withReadOnly } from '../src/http/access';
import {
  applyProductionLimits,
  normalizeDevtoolsOptions,
  profileFromEnvironment,
} from '../src/options';

const withNodeEnv = async <T>(value: string, fn: () => Promise<T> | T): Promise<T> => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
};

describe('profiles', () => {
  it('derives the profile from NODE_ENV', () => {
    expect(profileFromEnvironment('production')).toBe('production');
    expect(profileFromEnvironment('STAGING')).toBe('staging');
    expect(profileFromEnvironment('test')).toBe('development');
    expect(profileFromEnvironment(undefined)).toBe('development');
  });

  it('fills panels, readOnly and sampleRate from the profile', () => {
    const staging = normalizeDevtoolsOptions({ profile: 'staging' });
    expect(staging.panels.models).toBe(false);
    expect(staging.panels.logs).toBe(true);
    expect(staging.readOnly).toBe(false);
    expect(staging.sampleRate).toBe(0.25);

    const production = normalizeDevtoolsOptions({ profile: 'production' });
    const on = Object.entries(production.panels)
      .filter(([, enabled]) => enabled)
      .map(([id]) => id)
      .sort();
    expect(on).toEqual(['boot', 'errors', 'graph', 'performance', 'routes', 'temporal']);
    expect(production.readOnly).toBe(true);
    expect(production.sampleRate).toBe(0.05);
    expect(production.temporal.listWorkflows).toBe(false);
  });

  it('lets explicit options win over the profile', () => {
    const normalized = normalizeDevtoolsOptions({
      profile: 'production',
      panels: { requests: true, graph: false },
      sampleRate: 0.5,
      temporal: { listWorkflows: true },
    });
    expect(normalized.panels.requests).toBe(true);
    expect(normalized.panels.graph).toBe(false);
    expect(normalized.sampleRate).toBe(0.5);
    expect(normalized.temporal.listWorkflows).toBe(true);
  });

  it('clamps sampleRate and falls back on junk', () => {
    expect(normalizeDevtoolsOptions({ sampleRate: 4 }).sampleRate).toBe(1);
    expect(normalizeDevtoolsOptions({ sampleRate: -1 }).sampleRate).toBe(0);
    expect(normalizeDevtoolsOptions({ sampleRate: Number.NaN }).sampleRate).toBe(1);
    expect(
      normalizeDevtoolsOptions({ profile: 'staging', sampleRate: 'x' as unknown as number })
        .sampleRate,
    ).toBe(0.25);
  });

  it('normalizes temporal options', () => {
    const { temporal } = normalizeDevtoolsOptions({
      temporal: {
        taskQueues: [' orders ', 'orders', ''],
        pollIntervalMs: 100,
        uiUrl: 'http://ui:8080/',
      },
    });
    expect(temporal.taskQueues).toEqual(['orders']);
    expect(temporal.pollIntervalMs).toBe(2000);
    expect(temporal.uiUrl).toBe('http://ui:8080');
  });
});

describe('applyProductionLimits', () => {
  it('passes options through outside production', () => {
    const options = normalizeDevtoolsOptions({ readOnly: false });
    expect(applyProductionLimits(options, false)).toEqual({ options, notes: [] });
  });

  it('forces read-only and refuses sensitive panels in production', () => {
    const options = normalizeDevtoolsOptions({ profile: 'development', readOnly: false });
    const { options: limited, notes } = applyProductionLimits(options, true);
    expect(limited.readOnly).toBe(true);
    expect(limited.panels.logs).toBe(false);
    expect(limited.panels.config).toBe(false);
    expect(limited.panels.models).toBe(false);
    expect(limited.panels.requests).toBe(true);
    expect(notes.some((n) => n.includes('readOnly forced'))).toBe(true);
    expect(notes.filter((n) => n.includes('refused'))).toHaveLength(3);
  });

  it('keeps sensitive panels with the second key', () => {
    const options = normalizeDevtoolsOptions({
      panels: { logs: true },
      allowSensitiveInProduction: true,
    });
    const { options: limited } = applyProductionLimits(options, true);
    expect(limited.panels.logs).toBe(true);
    expect(limited.readOnly).toBe(true);
  });
});

describe('bus capture and sampling', () => {
  it('drops event types outside the capture set', () => {
    const bus = new DevtoolsBus();
    bus.arm();
    bus.setCapture(['exception']);
    bus.emit({ type: 'log', level: 'INFO', message: 'x', at: 1 });
    bus.emit({ type: 'exception', name: 'E', message: 'm', at: 1 });
    expect(bus.listLogs()).toHaveLength(0);
    expect(bus.listExceptions()).toHaveLength(1);
  });

  it('sampleRate 0 keeps no request-tagged events but keeps exceptions without their id', () => {
    const bus = new DevtoolsBus();
    bus.arm();
    bus.setSampleRate(0);
    bus.emit({ type: 'request:start', requestId: 'r1', kind: 'http', name: 'GET /', at: 1 });
    bus.emit({ type: 'log', requestId: 'r1', level: 'INFO', message: 'x', at: 1 });
    bus.emit({ type: 'log', level: 'INFO', message: 'untagged', at: 1 });
    bus.emit({ type: 'exception', requestId: 'r1', name: 'E', message: 'm', at: 1 });
    expect(bus.listRequests({})).toHaveLength(0);
    expect(bus.listLogs().map((l) => l.message)).toEqual(['untagged']);
    const [exception] = bus.listExceptions();
    expect(exception?.message).toBe('m');
    expect(exception?.requestId).toBeUndefined();
  });

  it('samples deterministically per request id', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `req-${i}`);
    const kept = ids.filter((id) => isRequestSampled(id, 0.5)).length;
    expect(kept).toBeGreaterThan(800);
    expect(kept).toBeLessThan(1200);
    for (const id of ids.slice(0, 50)) {
      expect(isRequestSampled(id, 0.5)).toBe(isRequestSampled(id, 0.5));
    }
    expect(isRequestSampled('x', 1)).toBe(true);
    expect(isRequestSampled('x', 0)).toBe(false);
  });

  it('keeps every event of a sampled request together', () => {
    const bus = new DevtoolsBus();
    bus.arm();
    bus.setSampleRate(0.5);
    const id = Array.from({ length: 100 }, (_, i) => `req-${i}`).find((x) =>
      isRequestSampled(x, 0.5),
    )!;
    bus.emit({ type: 'request:start', requestId: id, kind: 'http', name: 'GET /', at: 1 });
    bus.emit({ type: 'log', requestId: id, level: 'INFO', message: 'x', at: 1 });
    expect(bus.getRequest(id)?.logs).toHaveLength(1);
  });
});

describe('withReadOnly', () => {
  it('registers only safe methods when read-only', () => {
    const registered: string[] = [];
    const api = {
      logger: new Logger({ context: 'test' }),
      resolve: async () => undefined,
      registerRoute: (method: string, path: string) => {
        registered.push(`${method} ${path}`);
      },
    } as unknown as HttpRouteRegistrationApi;
    const wrapped = withReadOnly(api, true);
    wrapped.registerRoute('GET', '/a', () => null);
    wrapped.registerRoute('POST', '/b', () => null);
    wrapped.registerRoute('DELETE', '/c', () => null);
    expect(registered).toEqual(['GET /a']);
    expect(withReadOnly(api, false)).toBe(api);
  });
});

describe('panels when mounted', () => {
  let app: HttpApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    getDevtoolsBus().reset();
    getDevtoolsBus().disarm();
    clearHttpRouteRegistrars();
    resetDevtoolsIntegrationForTests();
  });

  const boot = async (options: NaelDevtoolsOptions) => {
    clearHttpRouteRegistrars();
    resetDevtoolsIntegrationForTests();
    @Module({ imports: [NaelDevtoolsModule.forRoot({ enabled: true, ...options })] })
    class AppModule {}
    app = await createHttpApplication(AppModule, {});
    return app;
  };

  const call = (method: string, path: string) =>
    app!.handle(
      new Request(`http://localhost:3000${path}`, {
        method,
        headers: { host: 'localhost:3000', 'x-nael-devtools': '1' },
      }),
      { clientAddress: '127.0.0.1' },
    );

  it('mounts every panel by default in development', async () => {
    await boot({});
    const body = (await (await call('GET', '/__nael/api/panels')).json()) as {
      profile: string;
      readOnly: boolean;
      panels: { id: string }[];
    };
    expect(body.profile).toBe('development');
    expect(body.readOnly).toBe(false);
    expect(body.panels.map((p) => p.id)).toContain('config');
    expect((await call('GET', '/__nael/api/config')).status).toBe(200);
  });

  it('a disabled panel has no routes and no tab entry', async () => {
    await boot({ panels: { orm: false } });
    expect((await call('GET', '/__nael/api/queries')).status).toBe(404);
    const body = (await (await call('GET', '/__nael/api/panels')).json()) as {
      panels: { id: string }[];
    };
    expect(body.panels.map((p) => p.id)).not.toContain('orm');
  });

  it('production: read-only forced, sensitive panels refused, writes 404', async () => {
    await withNodeEnv('production', async () => {
      await boot({
        allowInProduction: true,
        readOnly: false,
        panels: { scheduler: true, cache: true, logs: true },
      });
      expect((await call('POST', '/__nael/api/scheduler/job/run')).status).toBe(404);
      expect((await call('DELETE', '/__nael/api/cache/some-key')).status).toBe(404);
      expect((await call('GET', '/__nael/api/scheduler')).status).toBe(200);
      expect((await call('GET', '/__nael/api/logs')).status).toBe(404);
      expect((await call('GET', '/__nael/api/config')).status).toBe(404);
      const body = (await (await call('GET', '/__nael/api/panels')).json()) as {
        profile: string;
        readOnly: boolean;
        panels: { id: string }[];
      };
      expect(body.profile).toBe('production');
      expect(body.readOnly).toBe(true);
      expect(body.panels.map((p) => p.id).sort()).toEqual([
        'boot',
        'cache',
        'errors',
        'graph',
        'performance',
        'routes',
        'scheduler',
      ]);
    });
  });

  it('registers no devtools route as public', async () => {
    clearHttpRouteRegistrars();
    resetDevtoolsIntegrationForTests();
    ensureDevtoolsIntegration();
    const publicRoutes: string[] = [];
    const routes: string[] = [];
    const options = normalizeDevtoolsOptions({ enabled: true });
    const api = {
      logger: new Logger({ context: 'test' }),
      resolve: async (token: unknown) => {
        if (token === DEVTOOLS_OPTIONS) return options;
        throw new Error('not provided');
      },
      registerRoute: (
        method: string,
        path: string,
        _handler: unknown,
        routeOptions?: { public?: boolean },
      ) => {
        routes.push(`${method} ${path}`);
        if (routeOptions?.public) publicRoutes.push(`${method} ${path}`);
      },
    } as unknown as HttpRouteRegistrationApi;
    for (const registrar of listHttpRouteRegistrars()) {
      await registrar(api);
    }
    expect(routes.length).toBeGreaterThan(10);
    expect(publicRoutes).toEqual([]);
  });
});
