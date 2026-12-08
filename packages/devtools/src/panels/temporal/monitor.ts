import type { NormalizedTemporalOptions } from '../../interfaces/options';
import {
  deriveWorkerState,
  durationToMs,
  parseIdentity,
  quoteVisibilityValue,
  timestampToMs,
  toNumber,
  type SwarmWorkerReport,
  type SwarmWorkerState,
} from './state';

/** Structural view of `@nl-framework/temporal`'s `TemporalClient` (devtools must not import it). */
export interface SwarmTemporalClient {
  readonly address: string;
  readonly namespace: string;
  getClient(): Promise<SwarmSdkClient>;
}

/** The two SDK surfaces the panel uses. */
export interface SwarmSdkClient {
  workflowService: { describeTaskQueue(request: Record<string, unknown>): Promise<unknown> };
  workflow: {
    list(options: { query: string; pageSize?: number }): AsyncIterable<unknown>;
    /** Visibility count; absent on old SDKs, refused by some visibility stores. */
    count?(query?: string): Promise<{ count: number }>;
  };
}

export interface SwarmReportSource {
  list(): Promise<unknown[]>;
}

/** Temporal API enum values (`temporal.api.enums.v1`). */
const TASK_QUEUE_KIND_NORMAL = 1;
const TASK_QUEUE_TYPE = { workflow: 1, activity: 2 } as const;
/** `DESCRIBE_TASK_QUEUE_MODE_ENHANCED`: the only mode that returns backlog stats on servers before 1.27. */
const DESCRIBE_MODE_ENHANCED = 1;
type QueueType = keyof typeof TASK_QUEUE_TYPE;

export interface QueueTypeStats {
  pollers: number;
  backlog?: number;
  backlogAgeMs?: number;
  addRate?: number;
  dispatchRate?: number;
}

export interface QueueSummary {
  name: string;
  workflow: QueueTypeStats;
  activity: QueueTypeStats;
  workers: number;
  error?: string;
}

export interface WorkerView {
  identity: string;
  host: string;
  pid?: number;
  taskQueues: string[];
  state: SwarmWorkerState;
  lastSeenAt?: number;
  /** Poll rate the server reports, tasks/s (max across queue types). */
  ratePerSecond?: number;
  /** Present when the worker publishes telemetry. */
  load?: {
    inFlightActivities: number;
    inFlightWorkflowTasks: number;
    maxActivities?: number;
    maxWorkflowTasks?: number;
    cachedWorkflows: number;
    buildId?: string;
    activities: string[];
    startedAt: number;
    workflowPollerState?: string;
    activityPollerState?: string;
  };
}

export interface HostView {
  host: string;
  cpuPercent?: number;
  rssBytes?: number;
  workers: WorkerView[];
}

export interface SwarmSnapshot {
  connected: boolean;
  address?: string;
  namespace?: string;
  generatedAt: number;
  error?: string;
  queues: QueueSummary[];
  hosts: HostView[];
  totals: Record<SwarmWorkerState | 'workers', number>;
  listWorkflows: boolean;
  uiUrl?: string;
  /** Namespace-wide visibility counts; absent when the visibility store refuses counts. */
  workflowCounts?: { running: number; failedLastHour: number };
}

export interface WorkflowListItem {
  workflowId: string;
  runId?: string;
  type?: string;
  status?: string;
  taskQueue: string;
  startTime?: number;
  closeTime?: number;
}

interface PollerSeen {
  identity: string;
  taskQueue: string;
  type: QueueType;
  lastAccessAt?: number;
  ratePerSecond?: number;
}

/** How long the polling loop keeps running after the last live viewer leaves. */
const IDLE_GRACE_MS = 30_000;

const asReport = (value: unknown): SwarmWorkerReport | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const report = value as SwarmWorkerReport;
  return typeof report.identity === 'string' &&
    typeof report.taskQueue === 'string' &&
    report.status
    ? report
    : undefined;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Builds the swarm snapshot from the Temporal server (pollers + backlog per
 * queue) and worker reports. The server is polled only while someone watches:
 * a live stream subscriber keeps a loop running; a plain read refreshes the
 * cached snapshot when it is older than `pollIntervalMs`, and concurrent reads
 * share one refresh.
 */
export class TemporalSwarmMonitor {
  private cached: SwarmSnapshot | undefined;
  private refreshing: Promise<SwarmSnapshot> | undefined;
  private readonly listeners = new Set<(snapshot: SwarmSnapshot) => void>();
  private loop: ReturnType<typeof setInterval> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private reportsByIdentity = new Map<string, SwarmWorkerReport>();

  constructor(
    private readonly deps: {
      client?: SwarmTemporalClient;
      source?: SwarmReportSource;
      options: NormalizedTemporalOptions;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** The cached snapshot, refreshed first when older than the poll interval. */
  async snapshot(): Promise<SwarmSnapshot> {
    if (this.cached && this.now() - this.cached.generatedAt < this.deps.options.pollIntervalMs) {
      return this.cached;
    }
    return this.refresh();
  }

  /** Rebuild the snapshot now (concurrent callers share one rebuild). */
  refresh(): Promise<SwarmSnapshot> {
    this.refreshing ??= this.build()
      .then((snapshot) => {
        this.cached = snapshot;
        for (const listener of this.listeners) {
          try {
            listener(snapshot);
          } catch {
            // A broken stream must not stop the others.
          }
        }
        return snapshot;
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  /** Live updates; the polling loop runs while at least one listener exists (plus a grace period). */
  subscribe(listener: (snapshot: SwarmSnapshot) => void): () => void {
    this.listeners.add(listener);
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (!this.loop) {
      this.loop = setInterval(
        () => void this.refresh().catch(() => undefined),
        this.deps.options.pollIntervalMs,
      );
      (this.loop as { unref?: () => void }).unref?.();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && !this.idleTimer) {
        this.idleTimer = setTimeout(() => this.stopLoop(), IDLE_GRACE_MS);
        (this.idleTimer as { unref?: () => void }).unref?.();
      }
    };
  }

  /** Whether the background polling loop is running (tests, diagnostics). */
  isPolling(): boolean {
    return this.loop !== undefined;
  }

  stopLoop(): void {
    if (this.loop) clearInterval(this.loop);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.loop = undefined;
    this.idleTimer = undefined;
  }

  /** One worker with its full telemetry report (when it publishes one). */
  async getWorker(
    identity: string,
  ): Promise<{ worker: WorkerView; report?: SwarmWorkerReport } | undefined> {
    const snapshot = await this.snapshot();
    for (const host of snapshot.hosts) {
      const worker = host.workers.find((w) => w.identity === identity);
      if (worker) return { worker, report: this.reportsByIdentity.get(identity) };
    }
    return undefined;
  }

  /** Task queues the panel may query: configured ones plus those seen in reports. */
  async knownQueues(): Promise<string[]> {
    const snapshot = await this.snapshot();
    return snapshot.queues.map((q) => q.name);
  }

  /** Recent workflows on one known task queue, newest first (no memo, search attributes or payloads). */
  async listWorkflows(queue: string, limit: number): Promise<WorkflowListItem[] | undefined> {
    const { client } = this.deps;
    if (!client) return [];
    if (!(await this.knownQueues()).includes(queue)) return undefined;
    const sdk = await client.getClient();
    const items: WorkflowListItem[] = [];
    // No ORDER BY: SQL visibility (the dev server, Postgres, MySQL) refuses it with
    // INVALID_ARGUMENT, and every store already lists newest first. Sorted below too.
    const query = `TaskQueue=${quoteVisibilityValue(queue)}`;
    for await (const raw of sdk.workflow.list({ query, pageSize: limit })) {
      const info = raw as {
        workflowId?: string;
        runId?: string;
        type?: string;
        status?: { name?: string } | string;
        startTime?: Date;
        closeTime?: Date;
      };
      items.push({
        workflowId: String(info.workflowId ?? ''),
        runId: info.runId,
        type: info.type,
        status: typeof info.status === 'string' ? info.status : info.status?.name,
        taskQueue: queue,
        startTime: info.startTime instanceof Date ? info.startTime.getTime() : undefined,
        closeTime: info.closeTime instanceof Date ? info.closeTime.getTime() : undefined,
      });
      if (items.length >= limit) break;
    }
    return items.sort((a, b) => (b.startTime ?? 0) - (a.startTime ?? 0));
  }

  private async readReports(): Promise<SwarmWorkerReport[]> {
    if (!this.deps.source) return [];
    try {
      return (await this.deps.source.list())
        .map(asReport)
        .filter((r): r is SwarmWorkerReport => !!r);
    } catch {
      return [];
    }
  }

  private async build(): Promise<SwarmSnapshot> {
    const { client, options } = this.deps;
    const now = this.now();
    const reports = await this.readReports();
    this.reportsByIdentity = new Map(reports.map((r) => [r.identity, r]));

    const queueNames = [
      ...new Set([...options.taskQueues, ...reports.map((r) => r.taskQueue)]),
    ].sort();
    const queues = new Map<string, QueueSummary>(
      queueNames.map((name) => [
        name,
        { name, workflow: { pollers: 0 }, activity: { pollers: 0 }, workers: 0 },
      ]),
    );
    const pollers: PollerSeen[] = [];
    let connected = false;
    let error: string | undefined;
    let workflowCounts: SwarmSnapshot['workflowCounts'];

    if (client) {
      try {
        const sdk = await client.getClient();
        connected = true;
        const results = await Promise.allSettled(
          queueNames.flatMap((name) =>
            (Object.keys(TASK_QUEUE_TYPE) as QueueType[]).map(async (type) => {
              const summary = queues.get(name)!;
              try {
                const response = (await sdk.workflowService.describeTaskQueue({
                  namespace: client.namespace,
                  taskQueue: { name, kind: TASK_QUEUE_KIND_NORMAL },
                  taskQueueType: TASK_QUEUE_TYPE[type],
                  reportStats: true,
                })) as { pollers?: unknown[]; stats?: Record<string, unknown> | null };
                const list = response.pollers ?? [];
                summary[type].pollers = list.length;
                const stats = response.stats;
                if (stats) {
                  summary[type].backlog = toNumber(stats.approximateBacklogCount) ?? 0;
                  summary[type].backlogAgeMs = durationToMs(stats.approximateBacklogAge) ?? 0;
                  summary[type].addRate = toNumber(stats.tasksAddRate) ?? 0;
                  summary[type].dispatchRate = toNumber(stats.tasksDispatchRate) ?? 0;
                }
                for (const raw of list) {
                  const poller = raw as {
                    identity?: string;
                    lastAccessTime?: unknown;
                    ratePerSecond?: unknown;
                  };
                  if (!poller.identity) continue;
                  pollers.push({
                    identity: poller.identity,
                    taskQueue: name,
                    type,
                    lastAccessAt: timestampToMs(poller.lastAccessTime),
                    ratePerSecond: toNumber(poller.ratePerSecond),
                  });
                }
              } catch (queueError) {
                summary.error = errorMessage(queueError);
                throw queueError;
              }
            }),
          ),
        );
        // Connected when at least one call reached the server; when every call
        // failed (server down) report it instead of throwing — TemporalClient
        // reconnects on the next call.
        if (results.length) connected = results.some((r) => r.status === 'fulfilled');
        // Servers before 1.27 return no top-level `stats`; ask again in enhanced
        // mode, which reports them per type for the unversioned build.
        await Promise.allSettled(
          [...queues.values()]
            .filter((q) => !q.error && q.workflow.backlog === undefined && q.activity.backlog === undefined)
            .map((q) => this.fillEnhancedStats(sdk, client.namespace, q)),
        );
        workflowCounts = await this.countWorkflows(sdk, now);
        const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (failure) error = errorMessage(failure.reason);
      } catch (caught) {
        error = errorMessage(caught);
      }
    }

    // Merge server pollers and worker reports by identity.
    const workers = new Map<string, WorkerView & { queues: Set<string> }>();
    const ensure = (identity: string): WorkerView & { queues: Set<string> } => {
      let view = workers.get(identity);
      if (!view) {
        const parsed = parseIdentity(identity);
        view = {
          identity,
          host: parsed.host,
          pid: parsed.pid,
          taskQueues: [],
          state: 'stale',
          queues: new Set(),
        };
        workers.set(identity, view);
      }
      return view;
    };
    for (const poller of pollers) {
      const view = ensure(poller.identity);
      view.queues.add(poller.taskQueue);
      if (poller.lastAccessAt !== undefined)
        view.lastSeenAt = Math.max(view.lastSeenAt ?? 0, poller.lastAccessAt);
      if (poller.ratePerSecond !== undefined) {
        view.ratePerSecond = Math.max(view.ratePerSecond ?? 0, poller.ratePerSecond);
      }
    }
    for (const report of reports) {
      const view = ensure(report.identity);
      view.host = report.host || view.host;
      view.pid = report.pid ?? view.pid;
      view.queues.add(report.taskQueue);
      view.lastSeenAt = Math.max(view.lastSeenAt ?? 0, report.reportedAt);
      view.load = {
        inFlightActivities: report.status.numInFlightActivities,
        inFlightWorkflowTasks: report.status.numInFlightWorkflowActivations,
        maxActivities: report.slots.maxActivities,
        maxWorkflowTasks: report.slots.maxWorkflowTasks,
        cachedWorkflows: report.status.numCachedWorkflows,
        buildId: report.buildId,
        activities: report.activities,
        startedAt: report.startedAt,
        workflowPollerState: report.status.workflowPollerState,
        activityPollerState: report.status.activityPollerState,
      };
    }

    const hosts = new Map<string, HostView>();
    const totals: SwarmSnapshot['totals'] = {
      workers: 0,
      busy: 0,
      idle: 0,
      full: 0,
      stale: 0,
      polling: 0,
    };
    for (const view of workers.values()) {
      const report = this.reportsByIdentity.get(view.identity);
      const lastPollAt = pollers
        .filter((p) => p.identity === view.identity && p.lastAccessAt !== undefined)
        .reduce<number | undefined>((max, p) => Math.max(max ?? 0, p.lastAccessAt!), undefined);
      view.state = deriveWorkerState({
        report,
        lastPollAt,
        now,
        staleAfterMs: options.staleAfterMs,
      });
      const { queues: queueSet, ...rest } = view;
      const worker: WorkerView = { ...rest, taskQueues: [...queueSet].sort() };
      for (const name of worker.taskQueues) {
        const summary = queues.get(name);
        if (summary) summary.workers += 1;
      }
      totals.workers += 1;
      totals[worker.state] += 1;
      let host = hosts.get(worker.host);
      if (!host) {
        host = { host: worker.host, workers: [] };
        hosts.set(worker.host, host);
      }
      host.workers.push(worker);
      if (report) {
        host.rssBytes = (host.rssBytes ?? 0) + report.process.rssBytes;
        if (report.process.cpuPercent !== undefined) {
          host.cpuPercent = (host.cpuPercent ?? 0) + report.process.cpuPercent;
        }
      }
    }
    for (const host of hosts.values())
      host.workers.sort((a, b) => a.identity.localeCompare(b.identity));

    return {
      connected,
      address: client?.address,
      namespace: client?.namespace,
      generatedAt: now,
      error,
      queues: [...queues.values()],
      hosts: [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host)),
      totals,
      listWorkflows: options.listWorkflows,
      uiUrl: options.uiUrl,
      workflowCounts,
    };
  }

  private async fillEnhancedStats(
    sdk: SwarmSdkClient,
    namespace: string,
    summary: QueueSummary,
  ): Promise<void> {
    const response = (await sdk.workflowService.describeTaskQueue({
      namespace,
      taskQueue: { name: summary.name, kind: TASK_QUEUE_KIND_NORMAL },
      apiMode: DESCRIBE_MODE_ENHANCED,
      versions: { unversioned: true },
      taskQueueTypes: [TASK_QUEUE_TYPE.workflow, TASK_QUEUE_TYPE.activity],
      reportStats: true,
    })) as {
      versionsInfo?: Record<string, { typesInfo?: Record<string, { stats?: Record<string, unknown> | null }> }>;
    };
    const types = response.versionsInfo?.['']?.typesInfo;
    if (!types) return;
    for (const type of Object.keys(TASK_QUEUE_TYPE) as QueueType[]) {
      const stats = types[String(TASK_QUEUE_TYPE[type])]?.stats;
      if (!stats) continue;
      summary[type].backlog = toNumber(stats.approximateBacklogCount) ?? 0;
      summary[type].backlogAgeMs = durationToMs(stats.approximateBacklogAge) ?? 0;
      summary[type].addRate = toNumber(stats.tasksAddRate) ?? 0;
      summary[type].dispatchRate = toNumber(stats.tasksDispatchRate) ?? 0;
    }
  }

  /** Running and recently failed workflows across the namespace (counts only, no ids). */
  private async countWorkflows(
    sdk: SwarmSdkClient,
    now: number,
  ): Promise<SwarmSnapshot['workflowCounts']> {
    if (typeof sdk.workflow.count !== 'function') return undefined;
    try {
      const since = new Date(now - 3_600_000).toISOString();
      const [running, failed] = await Promise.all([
        sdk.workflow.count('ExecutionStatus="Running"'),
        sdk.workflow.count(`ExecutionStatus="Failed" AND CloseTime > "${since}"`),
      ]);
      return { running: running.count, failedLastHour: failed.count };
    } catch {
      return undefined;
    }
  }
}
