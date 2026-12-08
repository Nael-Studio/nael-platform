/**
 * End-to-end run against an ephemeral Temporal dev server (the `temporal` CLI,
 * started by `@temporalio/testing` on a random port — never the default 7233).
 * Executed in a subprocess by `integration.test.ts`; prints one JSON line.
 *
 * Usage: bun tests/integration/e2e.ts <path-to-temporal-cli>
 */
import 'reflect-metadata';
import { Injectable, Module } from '@nl-framework/core';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  Activities,
  ScheduleManager,
  TemporalClient,
  inProcessWorkerReports,
  type ScheduleDefinition,
} from '../../src';

const cliPath = process.argv[2];
if (!cliPath) throw new Error('usage: e2e.ts <temporal-cli-path>');

const env = await TestWorkflowEnvironment.createLocal({
  server: { executable: { type: 'existing-path', path: cliPath }, log: { format: 'pretty', level: 'warn' } },
});
const address = env.connection.options.address;
const out: Record<string, unknown> = { address };

try {
  const temporal = new TemporalClient({ address, namespace: env.namespace ?? 'default' });

  out.health = (await temporal.checkHealth()).status;

  const first = await temporal.startIdempotent('greetingWorkflow', {
    workflowId: 'e2e-greeting',
    taskQueue: 'e2e',
    args: ['Ada'],
  });
  const second = await temporal.startIdempotent('greetingWorkflow', {
    workflowId: 'e2e-greeting',
    taskQueue: 'e2e',
    args: ['Ada'],
  });
  out.starts = [first.started, second.started];
  out.sameRun = (await first.handle.describe()).runId === (await second.handle.describe()).runId;

  const schedules = new ScheduleManager(temporal, { owner: 'e2e' });
  const def: ScheduleDefinition = { scheduleId: 'e2e-schedule', taskQueue: 'e2e', workflowType: 'addWorkflow', interval: '1h', offset: '5m', args: [1, 2] };
  out.upserts = [await schedules.upsert(def), await schedules.upsert({ ...def, interval: '2h' })];
  const described = await (await temporal.getClient()).schedule.getHandle('e2e-schedule').describe();
  out.scheduleEvery = described.spec.intervals?.[0]?.every;
  await schedules.upsert({ ...def, scheduleId: 'e2e-stale' });
  // Visibility is eventually consistent: wait until the list shows both.
  for (let i = 0; i < 50; i += 1) {
    const ids: string[] = [];
    for await (const s of (await temporal.getClient()).schedule.list()) ids.push(s.scheduleId);
    if (ids.includes('e2e-stale') && ids.includes('e2e-schedule')) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  out.pruned = (await schedules.upsertAll([def], { removeUndeclared: true })).removed;

  const bunVersion = typeof Bun !== 'undefined' ? Bun.version : undefined;
  const workerSupported = !bunVersion || Bun.semver.satisfies(bunVersion, '>=1.4.0');
  out.workerSupported = workerSupported;

  if (workerSupported) {
    const { createTemporalWorker } = await import('../../src/worker');

    @Injectable()
    class Greeter {
      greeting(name: string) {
        return `Hello, ${name}`;
      }
    }

    @Activities()
    class GreetingActivities {
      constructor(private readonly greeter: Greeter) {}
      async greet(name: string) {
        return this.greeter.greeting(name);
      }
    }

    @Module({ providers: [Greeter, GreetingActivities] })
    class WorkerModule {}

    const worker = await createTemporalWorker({
      taskQueue: 'e2e',
      connection: env.nativeConnection,
      namespace: env.namespace ?? 'default',
      workflowsPath: new URL('../fixtures/workflows/index.ts', import.meta.url).href,
      module: WorkerModule,
      activities: { add: async (a: number, b: number) => a + b },
      shutdownSignals: false,
      logger: { info: () => undefined },
      telemetry: { sink: inProcessWorkerReports, intervalMs: 500 },
    });
    const running = worker.run();
    out.greeting = await first.handle.result();
    out.sum = await temporal.execute('addWorkflow', { workflowId: 'e2e-add', taskQueue: 'e2e', args: [2, 3] });

    // Telemetry join key: the identity in the worker's report must be one the
    // server lists as a poller of the queue (what the devtools panel merges on).
    const [report] = await inProcessWorkerReports.list();
    const service = (await temporal.getClient()).workflowService;
    const pollerIdentities = new Set<string>();
    for (const taskQueueType of [1, 2]) {
      const described = await service.describeTaskQueue({
        namespace: env.namespace ?? 'default',
        taskQueue: { name: 'e2e', kind: 1 },
        taskQueueType,
        reportStats: true,
      });
      for (const poller of described.pollers ?? []) if (poller.identity) pollerIdentities.add(poller.identity);
      out.statsReported = described.stats != null;
    }
    out.telemetryJoin = report !== undefined && pollerIdentities.has(report.identity);
    worker.shutdown();
    await running;
  }

  await temporal.close();
} finally {
  await env.teardown();
}

console.log(JSON.stringify(out));
