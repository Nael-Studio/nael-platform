# @nl-framework/temporal

First-class [Temporal](https://temporal.io) support for nl-framework:

- **`TemporalModule`**: one shared, lazily connected `TemporalClient` for the
  whole app. It reconnects after connection failures and closes on shutdown.
- **`startIdempotent`**: starts a workflow. If one with that workflow id
  already exists, you get its handle instead of an error.
- **`ScheduleManager`**: creates or updates schedules (safe to run again), and
  can delete schedules you no longer declare.
- **Workers** (`@nl-framework/temporal/worker`): `runTemporalWorker` sets up a
  worker and shuts it down cleanly on SIGINT/SIGTERM. Activities can be
  `@Activities()` classes resolved from the DI container.
- **Testing helpers** (`@nl-framework/temporal/testing`): a contract check that
  the worker exports every workflow type the client starts, plus a fake client.

## Installation

```bash
# API / client processes
bun add @nl-framework/temporal @temporalio/client

# worker processes also need the worker SDK and workflow API
bun add @temporalio/worker @temporalio/workflow
```

`@temporalio/client` is a required peer dependency. `@temporalio/worker` is an
optional one, because API processes don't need it. Entry points:

| Import | Loads | Use in |
| --- | --- | --- |
| `@nl-framework/temporal` | no `@temporalio/*` at import time; `@temporalio/client` is loaded on first connect | API / any app |
| `@nl-framework/temporal/worker` | `@temporalio/worker` | worker entrypoints |
| `@nl-framework/temporal/testing` | Node built-ins only | tests |

### Runtime support

- **Client** (`TemporalModule`, `TemporalClient`, `ScheduleManager`): runs
  under Bun. It is tested against a real Temporal dev server.
- **Worker**: the Temporal SDK refuses to create a `Worker` under Bun older
  than 1.4.0 (SDK 1.27 checks this; this repo pins Bun 1.3.5). On older Bun,
  run workers under Node, for example with `tsx src/worker.ts`. Use plain
  `node` only if your build resolves extensionless ESM imports: the
  nl-framework `dist/` output uses extensionless relative imports.

## Client side: API services

```ts
import { Module } from '@nl-framework/core';
import { ConfigModule, ConfigService } from '@nl-framework/config';
import { TemporalModule } from '@nl-framework/temporal';

@Module({
  imports: [
    // static
    TemporalModule.forRoot({ address: 'localhost:7233', namespace: 'default' }),

    // …or config-driven
    TemporalModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        address: config.get('TEMPORAL_ADDRESS'),
        namespace: config.get('TEMPORAL_NAMESPACE'),
        apiKey: config.get('TEMPORAL_API_KEY'), // Temporal Cloud; turns TLS on
        lazy: true,                             // default: connect on first use
        clientOptions: { identity: 'api' },
      }),
    }),
  ],
})
export class AppModule {}
```

Defaults:

| Option | Default |
| --- | --- |
| `address` | `TEMPORAL_ADDRESS`, then `localhost:7233` |
| `namespace` | `TEMPORAL_NAMESPACE`, then `default` |
| `apiKey` | `TEMPORAL_API_KEY` |
| `tls` | `true` when an API key is set, plaintext otherwise. Pass a `TLSConfig` for mTLS. |

With `lazy: true` (the default), a Temporal outage only affects the endpoints
that use Temporal. With `lazy: false`, the module connects during init and
boot fails if Temporal can't be reached.

```ts
import { Injectable } from '@nl-framework/core';
import { TemporalClient, isWorkflowNotFoundError } from '@nl-framework/temporal';

@Injectable()
export class EmailDispatchService {
  constructor(private readonly temporal: TemporalClient) {}

  async dispatch(job: EmailJob, id: string) {
    // "already started" is success: returns the existing run's handle.
    const { started, handle } = await this.temporal.startIdempotent('sendNotificationEmail', {
      workflowId: `email-${id}`,
      taskQueue: 'notification-worker',
      args: [job],
      workflowIdReusePolicy: 'REJECT_DUPLICATE', // a completed run also blocks a re-send
      workflowExecutionTimeout: '1d',
    });
    return { started, workflowId: handle.workflowId };
  }

  async status(workflowId: string) {
    try {
      const handle = await this.temporal.getHandle(workflowId);
      return (await handle.describe()).status.name;
    } catch (error) {
      if (isWorkflowNotFoundError(error)) return 'NOT_STARTED';
      throw error;
    }
  }

  // Full SDK surface, with reconnect-on-connection-failure:
  async raw() {
    return this.temporal.withClient((client) => client.workflow.count('WorkflowType = "x"'));
  }
}
```

`TemporalClient` API:

| Member | Notes |
| --- | --- |
| `getClient()` | The shared SDK `Client`. Connects on first use; concurrent callers share one connect attempt; a failed connect is retried on the next call. |
| `withClient(fn)` | Runs `fn(client)`. On a connection-level error (gRPC `UNAVAILABLE`, transport error) it drops the cached client so the next call reconnects. |
| `start` / `execute` / `signalWithStart` / `getHandle` | Thin wrappers over `client.workflow.*`, with the same reconnect handling. |
| `startIdempotent(type, options)` | Returns `{ started, workflowId, handle }`. Treats `WorkflowExecutionAlreadyStartedError` as `started: false`. |
| `checkHealth()` | Calls `GetSystemInfo` and returns `{ status: 'up' \| 'down', details }`. Never throws. |
| `reset()` / `close()` | Drop the connection and reconnect lazily / close permanently. `onModuleDestroy` calls `close()`. |
| `TemporalClient.create(options)` | Standalone instance outside DI, for scripts. |

Error helpers match by error name and gRPC code, so they still work when
`@temporalio/*` is installed more than once: `isWorkflowAlreadyStartedError`,
`isScheduleAlreadyRunningError`, `isWorkflowNotFoundError`,
`isScheduleNotFoundError`, `isConnectionError`.

### Health

`temporalIndicator()` works with `@nl-framework/health`. It doesn't import
that package; it just has the indicator shape.

```ts
HealthModule.forRoot({ indicators: [temporalIndicator()] });
```

## Schedules

```ts
import { ScheduleManager, TemporalClient } from '@nl-framework/temporal';

const schedules = new ScheduleManager(TemporalClient.create(), { owner: 'sync-worker' });

await schedules.upsertAll(
  [
    { scheduleId: 'ado-sync', taskQueue: 'sync-worker', workflowType: 'azureDevOpsSyncWorkflow', interval: '30m' },
    // fires daily at 06:00 UTC: offset staggers dependent sweeps
    { scheduleId: 'dora-daily', taskQueue: 'sync-worker', workflowType: 'doraWorkflow', interval: '1d', offset: '6h' },
    { scheduleId: 'nightly', taskQueue: 'sync-worker', workflowType: 'nightlyWorkflow', cron: '0 2 * * *', overlap: 'BUFFER_ONE' },
  ],
  { removeUndeclared: true }, // deletes schedules stamped owner=sync-worker that are no longer listed
);
```

- `upsert` tries to create the schedule. If it gets `ScheduleAlreadyRunning`
  (the SDK's typed error, which has no gRPC code) or `ALREADY_EXISTS`, it
  updates the existing schedule's spec, policies and action instead.
- `upsertAll` keeps going past schedules that already exist, so a newly added
  definition always gets created. It stops at the first real failure and
  rejects duplicate ids.
- `removeUndeclared: true` deletes only schedules whose owner memo
  (`nlFrameworkScheduleOwner`) matches this manager's `owner`, so one worker
  can never delete another's schedules. `{ match: 'prefix-' | /re/ | fn }`
  selects schedules by id instead.
- Inside a module, inject `ScheduleManager`. It is bound to the shared client,
  and its owner comes from `TemporalModule.forRoot({ scheduleOwner })`.

## Worker side

```ts
// apps/sync-worker/src/worker.ts
import { runTemporalWorker } from '@nl-framework/temporal/worker';
import * as azureDevOps from './activities/azure-devops';
import * as dora from './activities/dora';

await runTemporalWorker({
  taskQueue: 'sync-worker',
  workflowsPath: import.meta.url, // resolves to ./workflows next to this file
  activities: [azureDevOps, dora], // merged; duplicate activity names throw
  // address / namespace / tls / apiKey default exactly like the client
});
```

- **Shutdown.** On `SIGINT`/`SIGTERM` the worker stops polling and drains
  in-flight tasks, then closes its connection and DI context. Change the
  signals with `shutdownSignals`, or pass `false` and call `handle.shutdown()`
  yourself.
- **Errors.** `runTemporalWorker` logs startup failures and sets
  `process.exitCode = 1`. Pass `exitOnError: true` to exit immediately.
- **Lower-level API.** `createTemporalWorker(options)` builds the worker
  without running it and returns `{ worker, connection, activities, app, run(), shutdown() }`.
- **Extra settings.** `workerOptions` is passed through to `Worker.create`
  (concurrency limits, interceptors, `workflowBundle`, …). `connection` reuses
  an existing `NativeConnection`.

### Worker telemetry

Opt in to publishing each worker's status for dashboards such as the devtools
Temporal panel:

```ts
import { createTemporalWorker, inProcessWorkerReports, cacheStoreWorkerReports } from '@nl-framework/temporal/worker';

await runTemporalWorker({
  taskQueue: 'orders-sync',
  workflowsPath: import.meta.url,
  activities,
  // same process as the dashboard (development):
  telemetry: { sink: inProcessWorkerReports },
  // separate processes / hosts: a shared CacheStore, e.g. Redis
  // telemetry: { sink: cacheStoreWorkerReports(redisCacheStore), intervalMs: 5000 },
});
```

Every `intervalMs` (default 5000) the worker publishes a `WorkerReport`: its
Temporal identity (the same string the server lists for its pollers), host,
pid, task queue, build id, `Worker.getStatus()` counts, configured slot maxima
(unknown when a slot tuner is used), activity names and process RSS/CPU. It
never contains workflow or activity arguments, results or payloads. Reports
expire after three intervals and are removed on shutdown; a failing sink is
logged at most once a minute and never stops the worker.

`cacheStoreWorkerReports(store, { prefix })` works on any core `CacheStore`. The
dashboard reads it with the same store passed as the devtools
`temporal.reportSource`.

### DI-powered activities

```ts
import { Injectable, Module } from '@nl-framework/core';
import { Activities, Activity } from '@nl-framework/temporal';
import { runTemporalWorker } from '@nl-framework/temporal/worker';

@Activities()                       // every public method becomes an activity
export class RepositoryActivities {
  constructor(private readonly ado: AzureDevOpsService) {}
  async createRepository(input: CreateRepoInput) {
    return this.ado.createRepo(input);
  }
}

@Activities({ prefix: 'sonar.' })    // with @Activity(), only marked methods count
export class SonarActivities {
  @Activity() async provision(key: string) { /* … */ }
  @Activity('deprovisionProject') async remove(key: string) { /* … */ }
}

@Module({ providers: [AzureDevOpsService, RepositoryActivities, SonarActivities] })
class WorkerModule {}

await runTemporalWorker({
  taskQueue: 'provisioning-worker',
  workflowsPath: import.meta.url,
  module: WorkerModule,              // bootstrapped; @Activities() providers are auto-discovered
  activities: { legacyActivity },    // plain functions still work alongside
});
```

Which methods become activities:

- If any method has `@Activity()`, only those methods are registered.
- Otherwise every public prototype method is registered, except names that
  start with `_`.
- Methods are bound to the instance the container resolves.

`collectActivities(sources, resolver)` builds the same activity map yourself.
`resolver` is anything with `get(token)`.

Workflow code runs in Temporal's deterministic sandbox and can't use DI. Keep
workflows as plain functions that use `proxyActivities`.

## Testing

### Workflow contract

If the client starts a workflow type that no worker registers, the run sits in
the queue and never executes. Add this check to the client's unit tests:

```ts
import { test } from 'bun:test';
import { assertWorkflowsRegistered, findUnregisteredWorkflowsByQueue } from '@nl-framework/temporal/testing';

test('every workflow the API starts is exported by the provisioning worker', () => {
  assertWorkflowsRegistered(
    ['createRepositoryWorkflow', 'grantProjectAccessWorkflow'],
    new URL('../../provisioning-worker/src/workflows/index.ts', import.meta.url),
  );
});

test('per queue', () => {
  expect(findUnregisteredWorkflowsByQueue({
    'provisioning-worker': { expected: provisioningStarts, source: new URL('…/provisioning-worker/src/workflows', import.meta.url) },
    'sync-worker': { expected: syncStarts, source: new URL('…/sync-worker/src/workflows', import.meta.url) },
  })).toEqual({});
});
```

Given a path or URL, the check parses the workflows module statically and
executes no code. It follows `export *` and `export { … } from` re-exports.
Any `export function`/`export const` counts as an export, so non-workflow
constants also count and the check errs on the lenient side. Given an
imported module object (`await import('…/workflows')`), it lists the
function-valued exports.

### Faking the client

`createFakeTemporalClient()` records starts and reports repeated workflow ids
as `started: false`. Swap it in for `TemporalClient` with your testing
module's provider override.

### `@temporalio/testing`

- **Time-skipping environment.** `TestWorkflowEnvironment.createTimeSkipping()`
  downloads Temporal's test-server binary on first use, and its workers need
  Bun ≥ 1.4 or Node.
- **No-download environment.** Run the installed Temporal CLI as an ephemeral
  dev server on a random port:

  ```ts
  const env = await TestWorkflowEnvironment.createLocal({
    server: { executable: { type: 'existing-path', path: '/opt/homebrew/bin/temporal' } },
  });
  const temporal = new TemporalClient({ address: env.connection.options.address });
  const worker = await createTemporalWorker({
    taskQueue: 'test', connection: env.nativeConnection, workflowsPath: '…', activities, shutdownSignals: false,
  });
  ```

- **Unit tests.** Use `TemporalClient`'s `clientFactory` option to swap in a
  fake SDK client.

This package's own `tests/integration.test.ts` uses this approach. It is
skipped when no `temporal` CLI is found (it never downloads one). Its worker
half runs only on Bun ≥ 1.4.
