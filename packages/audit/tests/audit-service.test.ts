import { describe, expect, it } from 'bun:test';
import { Application, Module, RequestContext, createRequestContextData } from '@nl-framework/core';
import { setClientAddress } from '@nl-framework/http';
import {
  AuditModule,
  AuditOutcome,
  AuditService,
  InMemoryAuditStore,
  getAuditCorrelationId,
  normalizeAuditOptions,
  resolveActor,
  resolveClientIp,
  type AuditModuleOptions,
  type AuditStore,
} from '../src';

const AUTH_STATE = Symbol.for('@nl-framework/auth/request-state');

const silentLogger = {
  create: () => ({ error: () => {}, warn: () => {}, info: () => {}, debug: () => {} }),
};

const make = (options: AuditModuleOptions = {}, store: AuditStore = new InMemoryAuditStore()) => ({
  service: new AuditService(normalizeAuditOptions(options), store, silentLogger as never),
  store: store as InMemoryAuditStore,
});

describe('AuditService.record', () => {
  it('fills defaults, redacts payload and metadata, and returns the stored event', async () => {
    const { service, store } = make();
    const event = await service.record({
      action: 'token.create',
      actor: { id: 'u1', email: 'u1@example.com' },
      payload: { name: 'ci', secret: 'abc' },
      metadata: { apiKey: 'k', note: 'ok' },
    });
    expect(event).not.toBeNull();
    expect(event!).toMatchObject({
      action: 'token.create',
      summary: 'token.create',
      outcome: AuditOutcome.SUCCESS,
      source: 'manual',
      actor: { kind: 'user', id: 'u1', email: 'u1@example.com', name: 'u1@example.com' },
      payload: { name: 'ci', secret: '[redacted]' },
      metadata: { apiKey: '[redacted]', note: 'ok' },
    });
    expect(store.all()).toHaveLength(1);
  });

  it('records a system actor when none is given', async () => {
    const { service } = make();
    expect((await service.record({ action: 'job.run' }))!.actor).toEqual({ kind: 'system' });
  });

  it('sets expiresAt from retention.days, and lets an event opt out', async () => {
    const { service } = make({ retention: { days: 10 } });
    const occurredAt = new Date('2026-01-01T00:00:00Z');
    const kept = await service.record({ action: 'a', occurredAt });
    expect(kept!.expiresAt).toEqual(new Date('2026-01-11T00:00:00Z'));
    const forever = await service.record({ action: 'b', occurredAt, expiresAt: null });
    expect(forever!.expiresAt).toBeUndefined();
  });

  it('rejects a non-positive retention', () => {
    expect(() => normalizeAuditOptions({ retention: { days: 0 } })).toThrow();
  });

  it('applies catalog defaults and refuses unknown actions under the refuse policy', async () => {
    const { service, store } = make({
      catalog: {
        unknownActions: 'refuse',
        actions: [{ action: 'role.update', category: 'SETTINGS', severity: 'SECURITY', payload: 'summary' }],
      },
    });
    const known = await service.record({ action: 'role.update', payload: { id: 'r1', permissions: ['a', 'b'] } });
    expect(known).toMatchObject({ category: 'SETTINGS', severity: 'SECURITY', payload: { id: 'r1', permissions: '[2 items]' } });
    expect(await service.record({ action: 'mystery.action' })).toBeNull();
    expect(store.all()).toHaveLength(1);
  });

  it('never throws when the store fails, synchronously or not', async () => {
    const asyncFail: AuditStore = { save: async () => Promise.reject(new Error('down')), query: async () => ({ items: [], limit: 1 }) };
    const syncFail: AuditStore = {
      save: () => {
        throw new Error('boom');
      },
      query: async () => ({ items: [], limit: 1 }),
    };
    expect(await make({}, asyncFail).service.record({ action: 'x' })).toBeNull();
    expect(await make({}, syncFail).service.record({ action: 'x' })).toBeNull();
    expect(await make({ awaitWrites: false }, asyncFail).service.record({ action: 'x' })).not.toBeNull();
  });

  it('picks up the ambient correlation id', async () => {
    const { service } = make();
    const data = createRequestContextData({ kind: 'http', name: 'test' });
    const event = await RequestContext.run(data, async () => {
      const id = getAuditCorrelationId();
      const recorded = await service.record({ action: 'x' });
      return { id, recorded };
    });
    expect(event.recorded!.correlationId).toBe(event.id);
  });

  it('queries through the store', async () => {
    const { service } = make();
    await service.record({ action: 'a', actor: { id: 'u1' }, target: { type: 'T', id: '1' } });
    await service.record({ action: 'b', actor: { id: 'u2' } });
    expect((await service.findForActor('u1')).items.map((e) => e.action)).toEqual(['a']);
    expect((await service.findForTarget('T', '1')).items).toHaveLength(1);
  });
});

describe('resolveActor', () => {
  it('reads the session parked by the auth guards', () => {
    const context = { [AUTH_STATE]: { user: { id: 'u1', email: 'e@x', name: 'Ada' }, session: {} } };
    expect(resolveActor(context)).toEqual({ kind: 'user', id: 'u1', email: 'e@x', name: 'Ada' });
  });

  it('ignores context.user and is anonymous without a session', () => {
    expect(resolveActor({ user: { id: 'spoofed' } })).toEqual({ kind: 'anonymous' });
    expect(resolveActor(undefined)).toEqual({ kind: 'anonymous' });
  });

  it('reads through an execution context and supports a custom mapping', () => {
    const graphqlExecution = {
      getContext: () => ({ [AUTH_STATE]: { user: { id: 'u5', role: 'svc' }, session: {} } }),
    };
    expect(
      resolveActor(graphqlExecution, (principal) => ({ kind: 'service', id: String(principal.user?.id) })),
    ).toEqual({ kind: 'service', id: 'u5' });
  });
});

describe('resolveClientIp', () => {
  const request = () => {
    const req = new Request('http://x/', { headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.2, 10.0.0.3' } });
    setClientAddress(req, '10.0.0.4');
    return { request: req, headers: req.headers };
  };

  it('uses the socket address unless trustProxy is set', () => {
    expect(resolveClientIp(request())).toBe('10.0.0.4');
  });

  it('treats trustProxy: true as one hop and counts hops for a number', () => {
    // The left-most entry is client-supplied and never trusted.
    expect(resolveClientIp(request(), { trustProxy: true })).toBe('10.0.0.3');
    expect(resolveClientIp(request(), { trustProxy: 1 })).toBe('10.0.0.3');
    expect(resolveClientIp(request(), { trustProxy: 2 })).toBe('10.0.0.2');
    expect(resolveClientIp(request(), { trustProxy: 10 })).toBe('203.0.113.9');
  });
});

describe('AuditModule.forRootAsync', () => {
  it('resolves options and a DI store factory', async () => {
    const STORE_TOKEN = Symbol('store');
    const store = new InMemoryAuditStore();

    @Module({ providers: [{ provide: STORE_TOKEN, useValue: store }], exports: [STORE_TOKEN] })
    class StoreModule {}

    @Module({
      imports: [
        StoreModule,
        AuditModule.forRootAsync({
          useFactory: () => ({
            retention: { days: 1 },
            store: { useFactory: (resolved: InMemoryAuditStore) => resolved, inject: [STORE_TOKEN] },
          }),
        }),
      ],
    })
    class RootModule {}

    const app = new Application();
    const context = await app.bootstrap(RootModule);
    try {
      const service = await context.get(AuditService);
      const event = await service.record({ action: 'async.works' });
      expect(event!.expiresAt).toBeInstanceOf(Date);
      expect(store.all().map((e) => e.action)).toEqual(['async.works']);
    } finally {
      await app.close();
    }
  });
});
