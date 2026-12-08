import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { Injectable, Module } from '@nl-framework/core';

// `@temporalio/worker` is mocked: Worker.create under Bun < 1.4 is refused by
// the SDK itself, and these tests are about the wiring, not the SDK. See
// tests/integration.test.ts for the real end-to-end run.
const state = {
  connects: [] as unknown[],
  connectionClosed: 0,
  created: [] as any[],
  runtimeInstalls: [] as unknown[],
  runResolvers: [] as Array<() => void>,
  failCreate: null as Error | null,
};

class FakeWorker {
  private status = 'INITIALIZED';
  constructor(readonly options: any) {}
  getState() {
    return this.status;
  }
  getStatus() {
    return {
      runState: this.status,
      workflowPollerState: 'POLLING',
      activityPollerState: 'POLLING',
      hasOutstandingWorkflowPoll: true,
      hasOutstandingActivityPoll: true,
      numInFlightWorkflowActivations: 1,
      numInFlightActivities: 2,
      numInFlightNonLocalActivities: 2,
      numInFlightLocalActivities: 0,
      numCachedWorkflows: 3,
      numHeartbeatingActivities: 0,
    };
  }
  run() {
    this.status = 'RUNNING';
    return new Promise<void>((resolve) => {
      state.runResolvers.push(() => {
        this.status = 'STOPPED';
        resolve();
      });
    });
  }
  shutdown() {
    if (this.status !== 'RUNNING') throw new Error(`Not running. Current state: ${this.status}`);
    this.status = 'DRAINING';
    state.runResolvers.shift()?.();
  }
}

mock.module('@temporalio/worker', () => ({
  NativeConnection: {
    connect: async (options: unknown) => {
      state.connects.push(options);
      return {
        close: async () => {
          state.connectionClosed += 1;
        },
      };
    },
  },
  Runtime: {
    install: (options: unknown) => {
      state.runtimeInstalls.push(options);
    },
  },
  Worker: {
    create: async (options: any) => {
      if (state.failCreate) throw state.failCreate;
      const worker = new FakeWorker(options);
      state.created.push(worker);
      return worker;
    },
  },
}));

const { createTemporalWorker, runTemporalWorker, resolveWorkflowsPath, Activities, WORKER_REPORT_KEYS } =
  await import('../src/worker');

const quiet = { info: () => undefined, error: () => undefined, warn: () => undefined, log: () => undefined };

beforeEach(() => {
  state.connects = [];
  state.connectionClosed = 0;
  state.created = [];
  state.runResolvers = [];
  state.failCreate = null;
  delete process.env.TEMPORAL_ADDRESS;
});

describe('resolveWorkflowsPath', () => {
  it('resolves an entry import.meta.url to the sibling workflows dir', () => {
    expect(resolveWorkflowsPath('file:///app/src/worker.ts')).toBe('/app/src/workflows');
    expect(resolveWorkflowsPath('file:///app/src/index.ts')).toBe('/app/src/workflows');
    expect(resolveWorkflowsPath('file:///app/src/main.ts', './flows')).toBe('/app/src/flows');
  });

  it('keeps URLs that already point at the workflows module, and plain paths', () => {
    expect(resolveWorkflowsPath('file:///app/src/workflows/index.ts')).toBe('/app/src/workflows/index.ts');
    expect(resolveWorkflowsPath('file:///app/src/workflows.ts')).toBe('/app/src/workflows.ts');
    expect(resolveWorkflowsPath('/abs/workflows')).toBe('/abs/workflows');
  });
});

describe('createTemporalWorker', () => {
  it('connects, merges activities and passes options to Worker.create', async () => {
    const handle = await createTemporalWorker({
      taskQueue: 'sync-worker',
      address: 'temporal:7233',
      namespace: 'ns',
      workflowsPath: 'file:///app/src/worker.ts',
      activities: [{ a: async () => 1 }, { b: async () => 2 }],
      workerOptions: { maxConcurrentActivityTaskExecutions: 5 },
      logger: quiet,
    });

    expect(state.connects).toEqual([{ address: 'temporal:7233' }]);
    expect(state.runtimeInstalls[0]).toEqual({ shutdownSignals: ['SIGINT', 'SIGTERM'] });
    const options = state.created[0].options;
    expect(options).toMatchObject({
      taskQueue: 'sync-worker',
      namespace: 'ns',
      workflowsPath: '/app/src/workflows',
      maxConcurrentActivityTaskExecutions: 5,
    });
    expect(Object.keys(options.activities).sort()).toEqual(['a', 'b']);
    expect(handle.activities).toBe(options.activities);
  });

  it('publishes telemetry while running and removes it on shutdown', async () => {
    const published: Array<{ report: Record<string, unknown>; ttlMs: number }> = [];
    const removed: string[] = [];
    const sink = {
      publish: async (report: any, ttlMs: number) => void published.push({ report, ttlMs }),
      remove: async (identity: string) => void removed.push(identity),
    };
    const handle = await createTemporalWorker({
      taskQueue: 'orders',
      namespace: 'ns',
      activities: { reserveStock: async () => 1, chargeCard: async () => 2 },
      workerOptions: { identity: 'w-1@host-a', maxConcurrentActivityTaskExecutions: 10 } as never,
      telemetry: { sink, intervalMs: 1000 },
      logger: quiet,
    });
    const running = handle.run();
    await new Promise((r) => setTimeout(r, 10));
    expect(published).toHaveLength(1);
    const { report, ttlMs } = published[0]!;
    expect(ttlMs).toBe(3000);
    // Exactly these keys: counts, names and process stats — no payloads.
    expect(Object.keys(report).sort()).toEqual([...WORKER_REPORT_KEYS].sort());
    expect(report).toMatchObject({
      identity: 'w-1@host-a',
      namespace: 'ns',
      taskQueue: 'orders',
      pid: process.pid,
      slots: { maxActivities: 10, maxWorkflowTasks: undefined },
      activities: ['chargeCard', 'reserveStock'],
    });
    expect((report.status as { numInFlightActivities: number }).numInFlightActivities).toBe(2);
    handle.shutdown();
    await running;
    expect(removed).toEqual(['w-1@host-a']);
  });

  it('keeps running when the telemetry sink fails', async () => {
    const warnings: unknown[] = [];
    const handle = await createTemporalWorker({
      taskQueue: 'q',
      activities: {},
      telemetry: {
        sink: {
          publish: async () => {
            throw new Error('redis down');
          },
        },
      },
      logger: { ...quiet, warn: (m: string) => void warnings.push(m) },
    });
    const running = handle.run();
    await new Promise((r) => setTimeout(r, 10));
    handle.shutdown();
    await running;
    expect(warnings).toHaveLength(1);
  });

  it('runs until shutdown, then closes the connection it opened', async () => {
    const handle = await createTemporalWorker({ taskQueue: 'q', activities: {}, logger: quiet });
    const running = handle.run();
    expect(handle.run()).toBe(running);
    await Promise.resolve();
    handle.shutdown();
    handle.shutdown(); // idempotent
    await running;
    expect(state.connectionClosed).toBe(1);
  });

  it('does not close a connection it was given', async () => {
    let closed = false;
    const connection = { close: async () => void (closed = true) } as never;
    const handle = await createTemporalWorker({ taskQueue: 'q', connection, logger: quiet });
    const running = handle.run();
    await Promise.resolve();
    handle.shutdown();
    await running;
    expect(state.connects).toHaveLength(0);
    expect(closed).toBe(false);
  });

  it('bootstraps a module, discovers @Activities() providers and closes the context', async () => {
    let destroyed = false;

    @Injectable()
    class Repo {
      find(id: string) {
        return { id, name: 'Ada' };
      }
      onModuleDestroy() {
        destroyed = true;
      }
    }

    @Activities()
    class UserActivities {
      constructor(private readonly repo: Repo) {}
      async loadUser(id: string) {
        return this.repo.find(id);
      }
    }

    @Module({ providers: [Repo, UserActivities] })
    class WorkerModule {}

    const handle = await createTemporalWorker({
      taskQueue: 'q',
      module: WorkerModule,
      activities: { plain: async () => 'ok' },
      logger: quiet,
    });
    const activities = state.created[0].options.activities;
    expect(Object.keys(activities).sort()).toEqual(['loadUser', 'plain']);
    expect(await activities.loadUser('1')).toEqual({ id: '1', name: 'Ada' });
    expect(handle.app).toBeDefined();

    const running = handle.run();
    await Promise.resolve();
    handle.shutdown();
    await running;
    expect(destroyed).toBe(true);
  });

  it('releases the connection when Worker.create fails', async () => {
    state.failCreate = new Error('bad workflows path');
    await expect(createTemporalWorker({ taskQueue: 'q', logger: quiet })).rejects.toThrow('bad workflows path');
    expect(state.connectionClosed).toBe(1);
  });
});

describe('runTemporalWorker', () => {
  it('logs startup failures and sets a failing exit code', async () => {
    state.failCreate = new Error('nope');
    const errors: unknown[] = [];
    const previous = process.exitCode;
    await runTemporalWorker({ taskQueue: 'q', logger: { ...quiet, error: (...a: unknown[]) => void errors.push(a) } });
    expect(process.exitCode).toBe(1);
    expect(errors).toHaveLength(1);
    process.exitCode = previous;
  });
});
