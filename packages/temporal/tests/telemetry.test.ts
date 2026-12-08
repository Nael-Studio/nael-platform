import { afterEach, describe, expect, it } from 'bun:test';
import { InMemoryCacheStore } from '@nl-framework/core';
import {
  cacheStoreWorkerReports,
  createWorkerReporter,
  inProcessWorkerReports,
  type WorkerReport,
} from '../src/telemetry';

const report = (identity: string, overrides: Partial<WorkerReport> = {}): WorkerReport => ({
  identity,
  host: 'host-a',
  pid: 1,
  namespace: 'default',
  taskQueue: 'orders',
  startedAt: 1,
  reportedAt: Date.now(),
  status: {
    runState: 'RUNNING',
    workflowPollerState: 'POLLING',
    activityPollerState: 'POLLING',
    hasOutstandingWorkflowPoll: true,
    hasOutstandingActivityPoll: true,
    numInFlightWorkflowActivations: 0,
    numInFlightActivities: 0,
    numInFlightNonLocalActivities: 0,
    numInFlightLocalActivities: 0,
    numCachedWorkflows: 0,
    numHeartbeatingActivities: 0,
  },
  slots: {},
  activities: [],
  process: { rssBytes: 1 },
  ...overrides,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(() => inProcessWorkerReports.clear());

describe('inProcessWorkerReports', () => {
  it('lists unexpired reports and drops expired ones', async () => {
    await inProcessWorkerReports.publish(report('a'), 1000);
    await inProcessWorkerReports.publish(report('b'), 1);
    await sleep(5);
    expect((await inProcessWorkerReports.list()).map((r) => r.identity)).toEqual(['a']);
    await inProcessWorkerReports.remove('a');
    expect(await inProcessWorkerReports.list()).toEqual([]);
  });
});

describe('cacheStoreWorkerReports', () => {
  it('round-trips reports through a CacheStore', async () => {
    const store = cacheStoreWorkerReports(new InMemoryCacheStore());
    await store.publish(report('a'), 1000);
    await store.publish(report('b'), 1000);
    expect((await store.list()).map((r) => r.identity).sort()).toEqual(['a', 'b']);
    await store.remove?.('a');
    expect((await store.list()).map((r) => r.identity)).toEqual(['b']);
  });

  it('drops reports whose TTL has passed', async () => {
    const store = cacheStoreWorkerReports(new InMemoryCacheStore());
    await store.publish(report('short'), 5);
    await store.publish(report('long'), 1000);
    await sleep(20);
    expect((await store.list()).map((r) => r.identity)).toEqual(['long']);
  });

  it('uses the prefix for its keys', async () => {
    const cache = new InMemoryCacheStore();
    const store = cacheStoreWorkerReports(cache, { prefix: 'x:' });
    await store.publish(report('a'), 1000);
    expect(await cache.get('x:a')).toBeDefined();
    expect(await cache.get('x:__index')).toEqual({ a: expect.any(Number) });
  });
});

describe('createWorkerReporter', () => {
  it('publishes at once, then every interval, with TTL = 3 intervals', async () => {
    const ttls: number[] = [];
    const reporter = createWorkerReporter({
      intervalMs: 20,
      collect: () => report('a'),
      sink: { publish: async (_r, ttl) => void ttls.push(ttl) },
    });
    expect(reporter.ttlMs).toBe(60);
    reporter.start();
    reporter.start(); // idempotent
    await sleep(70);
    await reporter.stop();
    expect(ttls.length).toBeGreaterThanOrEqual(3);
    expect(ttls.every((t) => t === 60)).toBe(true);
  });

  it('publishes nothing after stop and removes the report last', async () => {
    const events: string[] = [];
    const reporter = createWorkerReporter({
      intervalMs: 10,
      collect: () => report('a'),
      sink: {
        publish: async () => {
          await sleep(15);
          events.push('publish');
        },
        remove: async () => void events.push('remove'),
      },
    });
    reporter.start();
    await sleep(1);
    await reporter.stop();
    await sleep(30);
    expect(events).toEqual(['publish', 'remove']);
  });

  it('logs sink failures at most once a minute', async () => {
    const warnings: unknown[] = [];
    const reporter = createWorkerReporter({
      intervalMs: 5,
      collect: () => report('a'),
      sink: {
        publish: async () => {
          throw new Error('down');
        },
      },
      logger: { warn: (m) => void warnings.push(m) },
    });
    reporter.start();
    await sleep(40);
    await reporter.stop();
    expect(warnings).toHaveLength(1);
  });
});
