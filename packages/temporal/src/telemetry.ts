import type { CacheStore } from '@nl-framework/core';

// Worker telemetry for dashboards (e.g. the devtools Temporal panel). This file
// is part of the client entry: it must not load `@temporalio/worker`.

/** Structural copy of the SDK's `WorkerStatus` (kept here so the client entry needs no worker types). */
export interface WorkerStatusSnapshot {
  runState: string;
  workflowPollerState: string;
  activityPollerState: string;
  hasOutstandingWorkflowPoll: boolean;
  hasOutstandingActivityPoll: boolean;
  numInFlightWorkflowActivations: number;
  numInFlightActivities: number;
  numInFlightNonLocalActivities: number;
  numInFlightLocalActivities: number;
  numCachedWorkflows: number;
  numHeartbeatingActivities: number;
}

/**
 * What one worker publishes about itself. Counts, names and process stats only:
 * never workflow or activity payloads, arguments, results or environment.
 */
export interface WorkerReport {
  /** The worker's Temporal identity — the same string the server reports for its pollers. */
  identity: string;
  host: string;
  pid: number;
  namespace: string;
  taskQueue: string;
  buildId?: string;
  startedAt: number;
  reportedAt: number;
  status: WorkerStatusSnapshot;
  /** Configured maxima; `undefined` when unknown (e.g. a slot tuner is used). */
  slots: { maxWorkflowTasks?: number; maxActivities?: number };
  /** Registered activity names. */
  activities: string[];
  process: { rssBytes: number; cpuPercent?: number };
}

export interface WorkerReportSink {
  /** Store or replace this worker's report; it should expire after `ttlMs`. */
  publish(report: WorkerReport, ttlMs: number): Promise<void>;
  /** Drop this worker's report (on shutdown). Best effort. */
  remove?(identity: string): Promise<void>;
}

export interface WorkerReportSource {
  /** Every unexpired report. */
  list(): Promise<WorkerReport[]>;
}

export type WorkerReportStore = WorkerReportSink & WorkerReportSource;

/** Keys a report carries — exported so tests (and reviewers) can pin the shape. */
export const WORKER_REPORT_KEYS: readonly (keyof WorkerReport)[] = [
  'identity',
  'host',
  'pid',
  'namespace',
  'taskQueue',
  'buildId',
  'startedAt',
  'reportedAt',
  'status',
  'slots',
  'activities',
  'process',
];

/**
 * In-memory report store for a worker that runs inside the same process as the
 * app serving the dashboard (common in development). Devtools reads it by
 * default. A module-level singleton.
 */
class InProcessWorkerReports implements WorkerReportStore {
  private readonly reports = new Map<string, { report: WorkerReport; expiresAt: number }>();

  async publish(report: WorkerReport, ttlMs: number): Promise<void> {
    this.reports.set(report.identity, { report, expiresAt: Date.now() + ttlMs });
  }

  async remove(identity: string): Promise<void> {
    this.reports.delete(identity);
  }

  async list(): Promise<WorkerReport[]> {
    const now = Date.now();
    const live: WorkerReport[] = [];
    for (const [identity, entry] of this.reports) {
      if (entry.expiresAt <= now) {
        this.reports.delete(identity);
      } else {
        live.push(entry.report);
      }
    }
    return live;
  }

  /** Test helper: forget every report. */
  clear(): void {
    this.reports.clear();
  }
}

export const inProcessWorkerReports = new InProcessWorkerReports();

export interface CacheStoreWorkerReportsOptions {
  /** Key prefix. Default `nael:temporal:workers:`. */
  prefix?: string;
}

/**
 * Report store on a core `CacheStore` (Redis for multi-host setups). The store
 * has no key listing, so an index key maps identity → last report time.
 *
 * Two workers rewriting the index at the same moment can lose one entry. That
 * is accepted: every worker re-adds itself on its next publish, so a missing
 * worker reappears within one reporting interval.
 */
export const cacheStoreWorkerReports = (
  store: CacheStore,
  options: CacheStoreWorkerReportsOptions = {},
): WorkerReportStore => {
  const prefix = options.prefix ?? 'nael:temporal:workers:';
  const indexKey = `${prefix}__index`;
  const keyOf = (identity: string) => `${prefix}${identity}`;
  const readIndex = async (): Promise<Record<string, number>> =>
    (await store.get<Record<string, number>>(indexKey)) ?? {};

  return {
    async publish(report, ttlMs) {
      await store.set(keyOf(report.identity), report, { ttl: ttlMs });
      const index = await readIndex();
      index[report.identity] = report.reportedAt;
      // Prune entries whose reports would have expired long ago.
      const cutoff = Date.now() - ttlMs * 10;
      for (const [identity, seen] of Object.entries(index)) {
        if (seen < cutoff) delete index[identity];
      }
      await store.set(indexKey, index, { ttl: ttlMs * 10 });
    },
    async remove(identity) {
      await store.delete(keyOf(identity));
      const index = await readIndex();
      if (identity in index) {
        delete index[identity];
        await store.set(indexKey, index);
      }
    },
    async list() {
      const index = await readIndex();
      const reports = await Promise.all(
        Object.keys(index).map((identity) => store.get<WorkerReport>(keyOf(identity))),
      );
      return reports.filter(
        (report): report is WorkerReport => report !== undefined && report !== null,
      );
    },
  };
};

export interface WorkerReporterOptions {
  sink: WorkerReportSink;
  /** Publish interval. Default 5000. Reports expire after three intervals. */
  intervalMs?: number;
  /** Build the current report. */
  collect: () => WorkerReport;
  logger?: { warn: (message: string, ...args: unknown[]) => void };
}

export interface WorkerReporter {
  /** Publish now and then every interval. Idempotent. */
  start(): void;
  /** Stop publishing and remove the report (best effort). */
  stop(): Promise<void>;
  readonly ttlMs: number;
}

const ERROR_LOG_INTERVAL_MS = 60_000;

/** Periodic publisher used by `createTemporalWorker`'s `telemetry` option. */
export const createWorkerReporter = (options: WorkerReporterOptions): WorkerReporter => {
  const intervalMs = options.intervalMs && options.intervalMs > 0 ? options.intervalMs : 5000;
  const ttlMs = intervalMs * 3;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastErrorLog = 0;
  let identity: string | undefined;
  let stopped = false;
  let inflight: Promise<void> | undefined;

  const publishOnce = async (): Promise<void> => {
    if (stopped) return;
    try {
      const report = options.collect();
      identity = report.identity;
      await options.sink.publish(report, ttlMs);
    } catch (error) {
      const now = Date.now();
      if (now - lastErrorLog >= ERROR_LOG_INTERVAL_MS) {
        lastErrorLog = now;
        options.logger?.warn('Failed to publish worker telemetry', error);
      }
    }
  };
  const publish = (): void => {
    // One publish at a time; a slow sink skips ticks instead of piling up.
    if (inflight) return;
    inflight = publishOnce().finally(() => {
      inflight = undefined;
    });
  };

  return {
    ttlMs,
    start() {
      if (timer || stopped) return;
      publish();
      timer = setInterval(publish, intervalMs);
      (timer as { unref?: () => void }).unref?.();
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      // Let a publish already in flight land first, so removal is final.
      await inflight;
      if (identity && options.sink.remove) {
        await options.sink.remove(identity).catch(() => undefined);
      }
    },
  };
};

/** CPU use of this process since the previous call, as a percentage of one core. */
export const createCpuSampler = (): (() => number | undefined) => {
  let last = process.cpuUsage();
  let lastAt = performance.now();
  return () => {
    const now = performance.now();
    const usage = process.cpuUsage(last);
    const elapsedMs = now - lastAt;
    last = process.cpuUsage();
    lastAt = now;
    if (elapsedMs <= 0) return undefined;
    return Math.round(((usage.user + usage.system) / 1000 / elapsedMs) * 1000) / 10;
  };
};
