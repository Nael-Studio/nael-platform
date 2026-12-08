import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Application, DiscoveryService, type ApplicationContext, type ClassType } from '@nl-framework/core';
import { NativeConnection, Runtime, Worker, type WorkerOptions } from '@temporalio/worker';
import {
  ACTIVITIES_METADATA_KEY,
} from './constants';
import {
  collectActivities,
  type ActivityMap,
  type ActivityResolver,
  type ActivitySource,
} from './activities';
import { resolveConnectionOptions, type TemporalConnectionOptions } from './connection-options';
import type { TemporalLogger } from './interfaces';
import {
  createCpuSampler,
  createWorkerReporter,
  type WorkerReport,
  type WorkerReportSink,
  type WorkerStatusSnapshot,
} from './telemetry';

export interface TemporalWorkerTelemetryOptions {
  /** Where to publish (e.g. `inProcessWorkerReports` or `cacheStoreWorkerReports(store)`). */
  sink: WorkerReportSink;
  /** Publish interval in ms. Default 5000; reports expire after three intervals. */
  intervalMs?: number;
}

export interface TemporalWorkerOptions extends TemporalConnectionOptions {
  /** Task queue to poll. */
  taskQueue: string;
  /**
   * Workflows module. Either a path (absolute, or a `file://` URL to the
   * workflows file/dir), or the caller's `import.meta.url` — a URL pointing at
   * a *file* that is not itself the workflows module resolves to the sibling
   * `workflowsDir` (default `./workflows`), matching the common layout
   * `src/worker.ts` + `src/workflows/index.ts`.
   * Omit when passing `workflowBundle` in `workerOptions`.
   */
  workflowsPath?: string;
  /** Sibling directory used when `workflowsPath` is an `import.meta.url`. Default `./workflows`. */
  workflowsDir?: string;
  /**
   * Activities: plain function maps (`import * as acts from './activities'`),
   * `@Activities()` classes (resolved from the DI container — needs `module`
   * or `app`), or instances of `@Activities()` classes.
   */
  activities?: ActivitySource | ActivitySource[];
  /**
   * Root module to bootstrap an nl-framework container for DI-powered
   * activities. Every `@Activities()` provider registered in it is discovered
   * automatically. The context is closed when the worker stops.
   */
  module?: ClassType;
  /** An already-bootstrapped context to resolve `@Activities()` classes from (not closed by the worker). */
  app?: ApplicationContext;
  /** Use an existing connection instead of connecting (not closed by the worker). */
  connection?: NativeConnection;
  /** Pass-through `Worker.create` options (maxConcurrent*, interceptors, bundlerOptions, …). */
  workerOptions?: Partial<Omit<WorkerOptions, 'connection' | 'taskQueue' | 'namespace' | 'activities'>>;
  /**
   * Signals that trigger a graceful shutdown (stop polling, drain in-flight
   * tasks, close the connection and DI context). Default `['SIGINT', 'SIGTERM']`.
   * `false` disables signal handling — call `shutdown()` yourself.
   */
  shutdownSignals?: NodeJS.Signals[] | false;
  /** Logger for lifecycle messages. Default `console`. */
  logger?: TemporalLogger;
  /**
   * Publish this worker's status (slots, in-flight work, poller state, build
   * id, activity names, process memory/CPU) for dashboards such as the devtools
   * Temporal panel. Off by default. Never includes payloads.
   */
  telemetry?: false | TemporalWorkerTelemetryOptions;
}

export interface TemporalWorkerHandle {
  readonly worker: Worker;
  readonly connection: NativeConnection;
  readonly activities: ActivityMap;
  readonly app?: ApplicationContext;
  /** Poll until shutdown, then release the connection and DI context. */
  run(): Promise<void>;
  /** Begin a graceful shutdown (idempotent). */
  shutdown(): void;
}

const workflowsModule = /(^|[\\/])workflows?(\.[cm]?[jt]s)?[\\/]?$/;

/**
 * Resolve `workflowsPath`. Plain paths are resolved as-is. A `file://` URL
 * naming a `workflows` file/dir (or anything inside a `workflows/` dir) is used
 * as-is too; any other `file://` URL — i.e. the entry's `import.meta.url` — is
 * resolved to its sibling `workflowsDir`.
 */
export const resolveWorkflowsPath = (workflowsPath: string, workflowsDir = './workflows'): string => {
  if (!workflowsPath.startsWith('file://')) return resolve(workflowsPath);
  const file = fileURLToPath(workflowsPath);
  if (workflowsModule.test(file) || /[\\/]workflows[\\/]/.test(file)) return file;
  return resolve(dirname(file), workflowsDir);
};

const consoleLogger: Required<TemporalLogger> = {
  log: (m, ...a) => console.log(m, ...a),
  info: (m, ...a) => console.log(m, ...a),
  warn: (m, ...a) => console.warn(m, ...a),
  error: (m, ...a) => console.error(m, ...a),
};

/** Every `@Activities()` provider class registered in a bootstrapped context. */
export const discoverActivityClasses = async (app: ApplicationContext): Promise<ClassType[]> => {
  const discovery = await app.get(DiscoveryService);
  return discovery
    .classesWithMetadata(ACTIVITIES_METADATA_KEY, discovery.getProviderClasses())
    .map((entry: { metatype: ClassType }) => entry.metatype);
};

const finiteOrUndefined = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * Build the telemetry `collect` function for one worker. Reads only counts and
 * configuration: the identity the server sees, configured slot maxima (unknown
 * when a tuner is used), the build id, and process memory/CPU.
 */
const buildReportCollector = (
  worker: Worker,
  options: TemporalWorkerOptions,
  namespace: string,
  activityNames: string[],
): (() => WorkerReport) => {
  const compiled = (worker as unknown as { options?: Record<string, unknown> }).options ?? {};
  const requested = (options.workerOptions ?? {}) as Record<string, unknown>;
  const host = hostname();
  const identity =
    typeof compiled.identity === 'string' && compiled.identity
      ? compiled.identity
      : typeof requested.identity === 'string' && requested.identity
        ? requested.identity
        : `${process.pid}@${host}`;
  const buildId =
    typeof compiled.buildId === 'string'
      ? compiled.buildId
      : typeof requested.buildId === 'string'
        ? requested.buildId
        : undefined;
  const slots = {
    maxWorkflowTasks: finiteOrUndefined(
      requested.maxConcurrentWorkflowTaskExecutions ?? compiled.maxConcurrentWorkflowTaskExecutions,
    ),
    maxActivities: finiteOrUndefined(
      requested.maxConcurrentActivityTaskExecutions ?? compiled.maxConcurrentActivityTaskExecutions,
    ),
  };
  const startedAt = Date.now();
  const cpu = createCpuSampler();
  return () => ({
    identity,
    host,
    pid: process.pid,
    namespace,
    taskQueue: options.taskQueue,
    buildId,
    startedAt,
    reportedAt: Date.now(),
    status: worker.getStatus() as unknown as WorkerStatusSnapshot,
    slots,
    activities: [...activityNames].sort(),
    process: { rssBytes: process.memoryUsage().rss, cpuPercent: cpu() },
  });
};

let runtimeConfigured = false;

const configureRuntimeSignals = (signals: NodeJS.Signals[] | false): void => {
  if (runtimeConfigured) return;
  runtimeConfigured = true;
  try {
    // The SDK runtime owns signal handling: on a shutdown signal it asks every
    // worker to stop polling and drain. Install it with *our* signal list.
    Runtime.install({ shutdownSignals: signals === false ? [] : signals });
  } catch {
    // Already instantiated (another worker or the testing env) — keep its config.
  }
};

/**
 * Connect, build the worker (and optionally a DI container for activities),
 * but do not start polling yet. Call `run()` on the returned handle.
 */
export const createTemporalWorker = async (
  options: TemporalWorkerOptions,
): Promise<TemporalWorkerHandle> => {
  const logger = { ...consoleLogger, ...(options.logger ?? {}) } as Required<TemporalLogger>;
  const tag = `[${options.taskQueue}]`;
  configureRuntimeSignals(options.shutdownSignals ?? ['SIGINT', 'SIGTERM']);

  let ownedApp: ApplicationContext | undefined;
  let ownedConnection: NativeConnection | undefined;

  const cleanup = async () => {
    if (ownedConnection) {
      await ownedConnection.close().catch((error: unknown) =>
        logger.error(`${tag} Failed to close Temporal connection`, error),
      );
      ownedConnection = undefined;
    }
    if (ownedApp) {
      await ownedApp.close().catch((error: unknown) =>
        logger.error(`${tag} Failed to close application context`, error),
      );
      ownedApp = undefined;
    }
  };

  try {
    let app = options.app;
    if (!app && options.module) {
      ownedApp = await new Application().bootstrap(options.module);
      app = ownedApp;
    }

    const sources: ActivitySource[] = options.activities === undefined
      ? []
      : Array.isArray(options.activities)
        ? options.activities
        : [options.activities];
    if (app) {
      for (const discovered of await discoverActivityClasses(app)) {
        if (!sources.includes(discovered)) sources.push(discovered);
      }
    }
    const resolver: ActivityResolver | undefined = app ? { get: (token) => app!.get(token) } : undefined;
    const activities = await collectActivities(sources, resolver);

    const resolved = resolveConnectionOptions(options);
    let connection = options.connection;
    if (!connection) {
      logger.info(`${tag} Connecting to Temporal at ${resolved.address}...`);
      ownedConnection = await NativeConnection.connect(
        resolved.connection as Parameters<typeof NativeConnection.connect>[0],
      );
      connection = ownedConnection;
    }

    const workflowsPath = options.workflowsPath
      ? resolveWorkflowsPath(options.workflowsPath, options.workflowsDir)
      : undefined;
    if (workflowsPath) logger.info(`${tag} Workflows path: ${workflowsPath}`);

    const worker = await Worker.create({
      ...(options.workerOptions ?? {}),
      ...(workflowsPath ? { workflowsPath } : {}),
      connection,
      namespace: resolved.namespace,
      taskQueue: options.taskQueue,
      activities,
    } as WorkerOptions);

    const reporter = options.telemetry
      ? createWorkerReporter({
          sink: options.telemetry.sink,
          intervalMs: options.telemetry.intervalMs,
          collect: buildReportCollector(worker, options, resolved.namespace, Object.keys(activities)),
          logger,
        })
      : undefined;

    let running: Promise<void> | undefined;

    const handle: TemporalWorkerHandle = {
      worker,
      connection,
      activities,
      app,
      run() {
        running ??= (async () => {
          logger.info(`${tag} Worker started.`);
          reporter?.start();
          try {
            await worker.run();
          } finally {
            await reporter?.stop();
            await cleanup();
            logger.info(`${tag} Worker shut down.`);
          }
        })();
        return running;
      },
      shutdown() {
        if (worker.getState() === 'RUNNING') {
          worker.shutdown();
        } else if (!running) {
          // Never ran: release the connection and DI context created for it.
          running = cleanup();
        }
      },
    };
    return handle;
  } catch (error) {
    await cleanup();
    throw error;
  }
};

/**
 * Create and run a worker until it shuts down (SIGINT/SIGTERM by default). A
 * startup or fatal failure is logged and sets `process.exitCode = 1`
 * (`exitOnError: true` exits immediately instead).
 *
 * @example
 * ```ts
 * // src/worker.ts
 * import { runTemporalWorker } from '@nl-framework/temporal/worker';
 * import * as activities from './activities';
 *
 * await runTemporalWorker({ taskQueue: 'sync-worker', workflowsPath: import.meta.url, activities });
 * ```
 */
export const runTemporalWorker = async (
  options: TemporalWorkerOptions & { exitOnError?: boolean },
): Promise<void> => {
  const logger = { ...consoleLogger, ...(options.logger ?? {}) } as Required<TemporalLogger>;
  try {
    const handle = await createTemporalWorker(options);
    await handle.run();
  } catch (error) {
    logger.error(`[${options.taskQueue}] Worker failed`, error);
    if (options.exitOnError) process.exit(1);
    process.exitCode = 1;
  }
};

export {
  Activities,
  Activity,
  collectActivities,
  getActivityNames,
  isActivitiesClass,
  type ActivitiesOptions,
  type ActivityFunction,
  type ActivityMap,
  type ActivityOptions,
  type ActivityResolver,
  type ActivitySource,
} from './activities';
export {
  resolveConnectionOptions,
  type TemporalConnectionOptions,
  type ResolvedConnectionOptions,
} from './connection-options';
export {
  inProcessWorkerReports,
  cacheStoreWorkerReports,
  createWorkerReporter,
  WORKER_REPORT_KEYS,
  type WorkerReport,
  type WorkerReportSink,
  type WorkerReportSource,
  type WorkerReportStore,
  type WorkerStatusSnapshot,
  type WorkerReporter,
  type WorkerReporterOptions,
  type CacheStoreWorkerReportsOptions,
} from './telemetry';
