import { afterEach, describe, expect, it } from 'bun:test';
import { Module } from '@nl-framework/core';
import {
  clearHttpRouteRegistrars,
  createHttpApplication,
  type HttpApplication,
} from '@nl-framework/http';
import { TemporalClient, inProcessWorkerReports, type WorkerReport } from '@nl-framework/temporal';
import { NaelDevtoolsModule } from '../src/module';
import type { NaelDevtoolsOptions } from '../src/interfaces/options';
import { getDevtoolsBus } from '../src/instrumentation';
import { resetDevtoolsIntegrationForTests } from '../src/http/registrar';
import { normalizeDevtoolsOptions } from '../src/options';
import { TemporalSwarmMonitor, type SwarmSdkClient } from '../src/panels/temporal/monitor';
import {
  deriveWorkerState,
  parseIdentity,
  quoteVisibilityValue,
  timestampToMs,
  type SwarmWorkerReport,
} from '../src/panels/temporal/state';

const NOW = 1_800_000_000_000;
const seconds = (ms: number) => ({ seconds: String(Math.floor(ms / 1000)), nanos: 0 });

const makeReport = (
  identity: string,
  overrides: Partial<SwarmWorkerReport> = {},
): SwarmWorkerReport => ({
  identity,
  host: 'pod-a',
  pid: 10,
  namespace: 'default',
  taskQueue: 'orders',
  startedAt: NOW - 60_000,
  reportedAt: NOW - 1000,
  status: { numInFlightActivities: 0, numInFlightWorkflowActivations: 0, numCachedWorkflows: 2 },
  slots: { maxActivities: 10, maxWorkflowTasks: 5 },
  activities: ['reserveStock'],
  process: { rssBytes: 100 * 1048576, cpuPercent: 12 },
  ...overrides,
});

interface FakeServer {
  calls: Array<Record<string, unknown>>;
  queries: string[];
  pollers: Record<
    string,
    Array<{ identity: string; lastAccessTime?: unknown; ratePerSecond?: number }>
  >;
  fail?: Error;
  /** Pre-1.27 server: legacy mode returns no stats, enhanced mode does. */
  legacyNoStats?: boolean;
  counts?: Record<string, number>;
}

const fakeTemporal = (server: FakeServer) => {
  const sdk: SwarmSdkClient = {
    workflowService: {
      describeTaskQueue: async (request) => {
        server.calls.push(request);
        if (server.fail) throw server.fail;
        const name = (request.taskQueue as { name: string }).name;
        const statsFor = (type: string) => ({
          approximateBacklogCount: { toString: () => (type === 'activity' ? '214' : '3') },
          approximateBacklogAge: { seconds: '2', nanos: 400_000_000 },
          tasksAddRate: 5,
          tasksDispatchRate: 4.5,
        });
        if (request.apiMode === 1) {
          return {
            versionsInfo: {
              '': { typesInfo: { '1': { stats: statsFor('workflow') }, '2': { stats: statsFor('activity') } } },
            },
          };
        }
        const type = request.taskQueueType === 1 ? 'workflow' : 'activity';
        return {
          pollers: server.pollers[`${name}:${type}`] ?? [],
          stats: server.legacyNoStats ? null : statsFor(type),
        };
      },
    },
    workflow: {
      count: async (query?: string) => {
        if (!server.counts) throw new Error('count not supported');
        return { count: server.counts[query ?? ''] ?? 0 };
      },
      list: ({ query }) => {
        server.queries.push(query);
        return (async function* () {
          for (let i = 0; i < 30; i += 1) {
            yield {
              workflowId: `order-${i}`,
              runId: `r${i}`,
              type: 'processOrder',
              status: { name: 'RUNNING' },
              startTime: new Date(NOW),
              memo: { secret: 'x' },
            };
          }
        })();
      },
    },
  };
  return { address: 'temporal:7233', namespace: 'default', getClient: async () => sdk };
};

const newServer = (): FakeServer => ({ calls: [], queries: [], pollers: {} });

describe('deriveWorkerState', () => {
  const base = { now: NOW, staleAfterMs: 60_000 };
  it.each([
    ['no report, recent poll', { lastPollAt: NOW - 1000 }, 'polling'],
    ['no report, old poll', { lastPollAt: NOW - 120_000 }, 'stale'],
    ['no report, no poll', {}, 'stale'],
    ['old report', { report: makeReport('a', { reportedAt: NOW - 120_000 }) }, 'stale'],
    ['idle', { report: makeReport('a') }, 'idle'],
    [
      'busy',
      {
        report: makeReport('a', {
          status: {
            numInFlightActivities: 3,
            numInFlightWorkflowActivations: 0,
            numCachedWorkflows: 0,
          },
        }),
      },
      'busy',
    ],
    [
      'activity slots full',
      {
        report: makeReport('a', {
          status: {
            numInFlightActivities: 10,
            numInFlightWorkflowActivations: 0,
            numCachedWorkflows: 0,
          },
        }),
      },
      'full',
    ],
    [
      'workflow slots full',
      {
        report: makeReport('a', {
          status: {
            numInFlightActivities: 0,
            numInFlightWorkflowActivations: 5,
            numCachedWorkflows: 0,
          },
        }),
      },
      'full',
    ],
    [
      'unknown max is never full',
      {
        report: makeReport('a', {
          slots: {},
          status: {
            numInFlightActivities: 999,
            numInFlightWorkflowActivations: 0,
            numCachedWorkflows: 0,
          },
        }),
      },
      'busy',
    ],
  ])('%s', (_name, input, expected) => {
    expect(deriveWorkerState({ ...base, ...input })).toBe(expected as never);
  });
});

describe('temporal state helpers', () => {
  it('parses the SDK default identity', () => {
    expect(parseIdentity('4821@worker-pod-a')).toEqual({ host: 'worker-pod-a', pid: 4821 });
    expect(parseIdentity('orders-worker-1')).toEqual({ host: 'orders-worker-1' });
  });

  it('converts protobuf timestamps', () => {
    expect(timestampToMs({ seconds: '10', nanos: 500_000_000 })).toBe(10_500);
    expect(timestampToMs(null)).toBeUndefined();
  });

  it('quotes visibility values', () => {
    expect(quoteVisibilityValue('a"b\\c')).toBe('"a\\"b\\\\c"');
  });
});

describe('TemporalSwarmMonitor', () => {
  const options = (overrides: NaelDevtoolsOptions['temporal'] = {}) =>
    normalizeDevtoolsOptions({ temporal: { taskQueues: ['orders', 'payments'], ...overrides } })
      .temporal;

  it('groups pollers by host, marks stale ones and reads queue stats', async () => {
    const server = newServer();
    server.pollers['orders:workflow'] = [
      { identity: '11@pod-a', lastAccessTime: seconds(NOW - 2000), ratePerSecond: 3 },
    ];
    server.pollers['orders:activity'] = [
      { identity: '11@pod-a', lastAccessTime: seconds(NOW - 1000) },
      { identity: '12@pod-b', lastAccessTime: seconds(NOW - 300_000) },
    ];
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    const snap = await monitor.snapshot();
    expect(snap.connected).toBe(true);
    expect(snap.hosts.map((h) => h.host)).toEqual(['pod-a', 'pod-b']);
    expect(snap.hosts[0]!.workers[0]).toMatchObject({
      identity: '11@pod-a',
      state: 'polling',
      pid: 11,
      ratePerSecond: 3,
    });
    expect(snap.hosts[1]!.workers[0]!.state).toBe('stale');
    const orders = snap.queues.find((q) => q.name === 'orders')!;
    expect(orders.workers).toBe(2);
    expect(orders.workflow.pollers).toBe(1);
    expect(orders.activity).toMatchObject({
      pollers: 2,
      backlog: 214,
      backlogAgeMs: 2400,
      dispatchRate: 4.5,
    });
    expect(snap.totals).toMatchObject({ workers: 2, polling: 1, stale: 1 });
    // Both queue types for both queues, with stats requested.
    expect(server.calls).toHaveLength(4);
    expect(server.calls[0]).toMatchObject({
      namespace: 'default',
      reportStats: true,
      taskQueue: { kind: 1 },
    });
  });

  it('falls back to enhanced-mode stats on servers that omit legacy stats (pre-1.27)', async () => {
    const server = newServer();
    server.legacyNoStats = true;
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    const snap = await monitor.snapshot();
    const orders = snap.queues.find((q) => q.name === 'orders')!;
    expect(orders.workflow.backlog).toBe(3);
    expect(orders.activity).toMatchObject({ backlog: 214, backlogAgeMs: 2400, dispatchRate: 4.5 });
    const enhanced = server.calls.filter((c) => c.apiMode === 1);
    expect(enhanced.length).toBeGreaterThan(0);
    expect(enhanced[0]).toMatchObject({ versions: { unversioned: true }, taskQueueTypes: [1, 2], reportStats: true });
  });

  it('counts running and recently failed workflows when the SDK supports count()', async () => {
    const server = newServer();
    server.counts = { 'ExecutionStatus="Running"': 7 };
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    expect((await monitor.snapshot()).workflowCounts).toEqual({ running: 7, failedLastHour: 0 });
  });

  it('omits workflow counts when count() fails', async () => {
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(newServer()),
      options: options(),
      now: () => NOW,
    });
    expect((await monitor.snapshot()).workflowCounts).toBeUndefined();
  });

  it('reports a server error as disconnected instead of throwing', async () => {
    const server = newServer();
    server.fail = new Error('14 UNAVAILABLE: connection refused');
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    const snap = await monitor.snapshot();
    expect(snap.connected).toBe(false);
    expect(snap.error).toContain('UNAVAILABLE');
    expect(snap.queues[0]!.error).toContain('UNAVAILABLE');
  });

  it('serves the cached snapshot within the poll interval and shares concurrent refreshes', async () => {
    const server = newServer();
    let now = NOW;
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => now,
    });
    await Promise.all([monitor.snapshot(), monitor.snapshot(), monitor.snapshot()]);
    expect(server.calls).toHaveLength(4);
    now += 1000;
    await monitor.snapshot();
    expect(server.calls).toHaveLength(4);
    now += 5000;
    await monitor.snapshot();
    expect(server.calls).toHaveLength(8);
    expect(monitor.isPolling()).toBe(false);
  });

  it('merges a worker report with its poller into one worker', async () => {
    const server = newServer();
    server.pollers['orders:activity'] = [
      { identity: '11@pod-a', lastAccessTime: seconds(NOW - 1000) },
    ];
    const report = makeReport('11@pod-a', {
      status: {
        numInFlightActivities: 4,
        numInFlightWorkflowActivations: 0,
        numCachedWorkflows: 1,
      },
    });
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      source: { list: async () => [report, { junk: true }] },
      options: options(),
      now: () => NOW,
    });
    const snap = await monitor.snapshot();
    expect(snap.totals.workers).toBe(1);
    const worker = snap.hosts[0]!.workers[0]!;
    expect(worker.state).toBe('busy');
    expect(worker.load).toMatchObject({
      inFlightActivities: 4,
      maxActivities: 10,
      activities: ['reserveStock'],
    });
    expect(snap.hosts[0]).toMatchObject({ cpuPercent: 12, rssBytes: 100 * 1048576 });
    expect((await monitor.getWorker('11@pod-a'))?.report?.identity).toBe('11@pod-a');
  });

  it('adds task queues named in reports and works without a client', async () => {
    const monitor = new TemporalSwarmMonitor({
      source: { list: async () => [makeReport('w1', { taskQueue: 'notifications' })] },
      options: normalizeDevtoolsOptions({}).temporal,
      now: () => NOW,
    });
    const snap = await monitor.snapshot();
    expect(snap.connected).toBe(false);
    expect(snap.queues.map((q) => q.name)).toEqual(['notifications']);
    expect(snap.totals.idle).toBe(1);
  });

  it('lists workflows only for known queues, capped, without extra fields', async () => {
    const server = newServer();
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    expect(await monitor.listWorkflows('x" OR TaskQueue="y', 5)).toBeUndefined();
    const list = (await monitor.listWorkflows('orders', 5))!;
    expect(list).toHaveLength(5);
    expect(Object.keys(list[0]!).sort()).toEqual(
      ['closeTime', 'runId', 'startTime', 'status', 'taskQueue', 'type', 'workflowId'].sort(),
    );
    expect(list[0]).toMatchObject({
      workflowId: 'order-0',
      status: 'RUNNING',
      type: 'processOrder',
    });
    expect(server.queries).toEqual(['TaskQueue="orders"']);
  });

  it('runs the polling loop only while subscribed', async () => {
    const server = newServer();
    const monitor = new TemporalSwarmMonitor({
      client: fakeTemporal(server),
      options: options(),
      now: () => NOW,
    });
    const seen: unknown[] = [];
    const unsubscribe = monitor.subscribe((s) => seen.push(s));
    expect(monitor.isPolling()).toBe(true);
    await monitor.refresh();
    expect(seen).toHaveLength(1);
    unsubscribe();
    expect(monitor.isPolling()).toBe(true); // grace period
    monitor.stopLoop();
    expect(monitor.isPolling()).toBe(false);
  });
});

describe('temporal panel when mounted', () => {
  let app: HttpApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    getDevtoolsBus().reset();
    getDevtoolsBus().disarm();
    clearHttpRouteRegistrars();
    resetDevtoolsIntegrationForTests();
    inProcessWorkerReports.clear();
  });

  const boot = async (options: NaelDevtoolsOptions, withClient = true) => {
    clearHttpRouteRegistrars();
    resetDevtoolsIntegrationForTests();
    const server = newServer();
    server.pollers['orders:activity'] = [
      { identity: '7@pod-z', lastAccessTime: seconds(Date.now()) },
    ];
    @Module({
      providers: withClient ? [{ provide: TemporalClient, useValue: fakeTemporal(server) }] : [],
      imports: [NaelDevtoolsModule.forRoot({ enabled: true, ...options })],
    })
    class AppModule {}
    app = await createHttpApplication(AppModule, {});
    return server;
  };

  const get = (path: string) =>
    app!.handle(
      new Request(`http://localhost:3000${path}`, { headers: { host: 'localhost:3000' } }),
      {
        clientAddress: '127.0.0.1',
      },
    );

  const panelIds = async () =>
    ((await (await get('/__nael/api/panels')).json()) as { panels: { id: string }[] }).panels.map(
      (p) => p.id,
    );

  it('serves the swarm snapshot, including in-process worker reports', async () => {
    await boot({ temporal: { taskQueues: ['orders'] } });
    await inProcessWorkerReports.publish(
      { ...makeReport('in-proc-1'), reportedAt: Date.now() } as unknown as WorkerReport,
      10_000,
    );
    expect(await panelIds()).toContain('temporal');
    const snap = (await (await get('/__nael/api/temporal')).json()) as {
      connected: boolean;
      totals: { workers: number };
      hosts: { host: string }[];
    };
    expect(snap.connected).toBe(true);
    expect(snap.totals.workers).toBe(2);
    expect(snap.hosts.map((h) => h.host).sort()).toEqual(['pod-a', 'pod-z']);
    expect((await get('/__nael/api/temporal/workers/in-proc-1')).status).toBe(200);
    expect((await get('/__nael/api/temporal/workers/nope')).status).toBe(404);
    expect((await get('/__nael/api/temporal/workflows?queue=orders')).status).toBe(200);
    expect((await get('/__nael/api/temporal/workflows?queue=other')).status).toBe(404);
  });

  it('listWorkflows: false removes the workflows route', async () => {
    await boot({ temporal: { taskQueues: ['orders'], listWorkflows: false } });
    expect((await get('/__nael/api/temporal/workflows?queue=orders')).status).toBe(404);
    expect((await get('/__nael/api/temporal')).status).toBe(200);
  });

  it('is not mounted without a TemporalClient or a report source', async () => {
    await boot({}, false);
    expect(await panelIds()).not.toContain('temporal');
    expect((await get('/__nael/api/temporal')).status).toBe(404);
  });
});
