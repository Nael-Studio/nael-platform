import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  Body,
  clearHttpGuards,
  clearHttpInterceptors,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Delete,
  Get,
  HttpException,
  Param,
  Post,
  registerHttpGuard,
  UseGuards,
  type GuardFunction,
  type HttpApplication,
} from '@nl-framework/http';
import {
  Audit,
  AuditModule,
  AuditOutcome,
  AuditService,
  InMemoryAuditStore,
  NoAudit,
  withAuditOnDenied,
  type AuditModuleOptions,
  type AuditStore,
} from '../src';

const ORIGIN = 'http://audit.local';
const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');

/** Stands in for the auth guard: parks a session where `getAuthPrincipal` reads it. */
const fakeAuth: GuardFunction = (context) => {
  const userId = context.getRequest().headers.get('x-test-user');
  if (userId) {
    (context.context as unknown as Record<symbol, unknown>)[AUTH_STATE] = {
      user: { id: userId, email: `${userId}@example.com`, name: `User ${userId}` },
      session: { id: 's1' },
    };
  }
  // A caller-controlled `context.user` must never be trusted as the actor.
  const spoof = context.getRequest().headers.get('x-spoof-user');
  if (spoof) {
    (context.context as unknown as Record<string, unknown>).user = { id: spoof };
  }
  return true;
};

const denyAll: GuardFunction = () => false;

@Controller('/projects')
class ProjectController {
  @Get('/')
  list() {
    return { items: [] };
  }

  @Audit({ action: 'project.export', target: { type: 'Project', id: 'params.id' } })
  @Get('/:id/export')
  exportOne(@Param('id') id: string) {
    return { id };
  }

  @Post('/')
  create(@Body() body: { name: string; apiToken?: string }) {
    return { id: 'p-1', name: body.name };
  }

  @Audit({ action: 'project.delete', target: { type: 'Project', id: 'params.id' }, payload: 'none' })
  @Delete('/:id')
  remove(@Param('id') id: string) {
    return { deleted: id };
  }

  @NoAudit()
  @Post('/:id/ping')
  ping() {
    return { ok: true };
  }

  @Post('/:id/boom')
  boom() {
    throw new Error('database exploded');
  }

  @Post('/:id/forbidden')
  forbidden() {
    throw HttpException.forbidden('not yours');
  }

  @Post('/:id/teapot')
  teapot() {
    return new Response('nope', { status: 403 });
  }

  @UseGuards(withAuditOnDenied(denyAll))
  @Post('/:id/guarded')
  guarded() {
    return { reached: true };
  }
}

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpGuards();
  clearHttpInterceptors();
  clearHttpRouteRegistrars();
});

const boot = async (options: AuditModuleOptions & { store?: AuditStore } = {}) => {
  const store = (options.store as InMemoryAuditStore | undefined) ?? new InMemoryAuditStore();
  registerHttpGuard(fakeAuth);

  @Module({
    imports: [AuditModule.forRoot({ http: true, ...options, store })],
    controllers: [ProjectController],
  })
  class RootModule {}

  app = await createHttpApplication(RootModule, { port: 0 });
  return { app, store: store as InMemoryAuditStore };
};

const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

describe('HTTP capture', () => {
  it('records non-GET handlers with actor, outcome, redacted payload and duration', async () => {
    const { app, store } = await boot();
    const res = await app.handle(
      post('/projects', { name: 'Apollo', apiToken: 'abc' }, { 'x-test-user': 'u1', 'user-agent': 'test-agent' }),
      { clientAddress: '10.0.0.7' },
    );
    expect(res.status).toBe(200);

    const [event] = store.all();
    expect(event).toBeDefined();
    expect(event!.action).toBe('ProjectController.create');
    expect(event!.source).toBe('http');
    expect(event!.outcome).toBe(AuditOutcome.SUCCESS);
    expect(event!.actor).toEqual({ kind: 'user', id: 'u1', email: 'u1@example.com', name: 'User u1' });
    expect(event!.clientIp).toBe('10.0.0.7');
    expect(event!.userAgent).toBe('test-agent');
    expect(event!.target).toEqual({ type: 'unknown', id: 'p-1', name: 'Apollo' });
    expect(event!.payload).toEqual({ params: {}, query: {}, body: { name: 'Apollo', apiToken: '[redacted]' } });
    expect(typeof event!.durationMs).toBe('number');
    expect(event!.correlationId).toBeString();
  });

  it('does not record GETs unless @Audit() opts them in', async () => {
    const { app, store } = await boot();
    await app.handle(new Request(`${ORIGIN}/projects`));
    expect(store.all()).toHaveLength(0);

    await app.handle(new Request(`${ORIGIN}/projects/p-9/export`));
    const [event] = store.all();
    expect(event!.action).toBe('project.export');
    expect(event!.target).toEqual({ type: 'Project', id: 'p-9' });
  });

  it('honours @NoAudit() and payload: none', async () => {
    const { app, store } = await boot();
    await app.handle(post('/projects/p-1/ping'));
    expect(store.all()).toHaveLength(0);

    await app.handle(new Request(`${ORIGIN}/projects/p-2`, { method: 'DELETE' }));
    const [event] = store.all();
    expect(event!.action).toBe('project.delete');
    expect(event!.payload).toBeUndefined();
  });

  it('records FAILURE for a thrown error and DENIED for 401/403', async () => {
    const { app, store } = await boot();
    expect((await app.handle(post('/projects/p-1/boom'))).status).toBe(500);
    expect((await app.handle(post('/projects/p-1/forbidden'))).status).toBe(403);
    expect((await app.handle(post('/projects/p-1/teapot'))).status).toBe(403);

    const byAction = new Map(store.all().map((event) => [event.action, event]));
    expect(byAction.get('ProjectController.boom')!.outcome).toBe(AuditOutcome.FAILURE);
    expect(byAction.get('ProjectController.boom')!.reason).toBe('database exploded');
    expect(byAction.get('ProjectController.forbidden')!.outcome).toBe(AuditOutcome.DENIED);
    expect(byAction.get('ProjectController.teapot')!.outcome).toBe(AuditOutcome.DENIED);
  });

  it('records a guard refusal through withAuditOnDenied()', async () => {
    const { app, store } = await boot();
    const res = await app.handle(post('/projects/p-1/guarded', {}, { 'x-test-user': 'u2' }));
    expect(res.status).toBe(403);
    const [event] = store.all();
    expect(event!.action).toBe('ProjectController.guarded');
    expect(event!.outcome).toBe(AuditOutcome.DENIED);
    expect(event!.actor.id).toBe('u2');
    expect(event!.summary).toStartWith('Refused:');
  });

  it('never takes the actor from a caller-settable context.user', async () => {
    const { app, store } = await boot();
    await app.handle(post('/projects', { name: 'x' }, { 'x-spoof-user': 'admin' }));
    const [event] = store.all();
    expect(event!.actor).toEqual({ kind: 'anonymous' });
  });

  it('ignores X-Forwarded-For and x-request-id unless trustProxy is set', async () => {
    const { app, store } = await boot();
    await app.handle(post('/projects', { name: 'x' }, { 'x-forwarded-for': '1.2.3.4', 'x-request-id': 'req-abc' }), {
      clientAddress: '10.0.0.1',
    });
    const [event] = store.all();
    expect(event!.clientIp).toBe('10.0.0.1');
    expect(event!.correlationId).not.toBe('req-abc');
  });

  it('honours X-Forwarded-For with trustProxy and x-request-id only with trustRequestId', async () => {
    const plain = await boot({ trustProxy: true });
    await plain.app.handle(
      post('/projects', { name: 'x' }, { 'x-forwarded-for': '1.2.3.4', 'x-request-id': 'req-abc' }),
      { clientAddress: '10.0.0.1' },
    );
    const [first] = plain.store.all();
    expect(first!.clientIp).toBe('1.2.3.4');
    expect(first!.correlationId).not.toBe('req-abc');
    await plain.app.close?.();

    const { app, store } = await boot({ trustProxy: 2, trustRequestId: true });
    await app.handle(
      post('/projects', { name: 'x' }, { 'x-forwarded-for': '1.2.3.4, 10.0.0.2', 'x-request-id': 'req-abc' }),
      { clientAddress: '10.0.0.1' },
    );
    const [event] = store.all();
    expect(event!.clientIp).toBe('1.2.3.4');
    expect(event!.correlationId).toBe('req-abc');
  });

  it('never fails the request when the store throws', async () => {
    const failing: AuditStore = {
      save: async () => {
        throw new Error('mongo down');
      },
      query: async () => ({ items: [], limit: 50 }),
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      const { app } = await boot({ store: failing });
      const res = await app.handle(post('/projects', { name: 'still works' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'p-1', name: 'still works' });
    } finally {
      console.error = originalError;
    }
  });

  it('does not install the interceptor when http capture is off', async () => {
    const { app, store } = await boot({ http: false });
    await app.handle(post('/projects', { name: 'x' }));
    expect(store.all()).toHaveLength(0);
    // The service is still available for explicit records.
    const service = await (app as unknown as { get<T>(t: unknown): Promise<T> }).get<AuditService>(AuditService);
    await service.record({ action: 'manual.thing' });
    expect(store.all()).toHaveLength(1);
  });
});
