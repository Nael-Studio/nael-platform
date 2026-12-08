/**
 * Pure helpers for the Temporal swarm panel: worker state, identity parsing and
 * protobuf value conversion. No SDK imports.
 */

export type SwarmWorkerState = 'busy' | 'idle' | 'full' | 'stale' | 'polling';

/** The subset of a `@nl-framework/temporal` `WorkerReport` the panel reads. */
export interface SwarmWorkerReport {
  identity: string;
  host: string;
  pid: number;
  namespace: string;
  taskQueue: string;
  buildId?: string;
  startedAt: number;
  reportedAt: number;
  status: {
    numInFlightWorkflowActivations: number;
    numInFlightActivities: number;
    numCachedWorkflows: number;
    workflowPollerState?: string;
    activityPollerState?: string;
    [key: string]: unknown;
  };
  slots: { maxWorkflowTasks?: number; maxActivities?: number };
  activities: string[];
  process: { rssBytes: number; cpuPercent?: number };
}

export interface DeriveStateInput {
  report?: SwarmWorkerReport;
  /** Most recent poll seen by the server for this identity (ms epoch). */
  lastPollAt?: number;
  now: number;
  staleAfterMs: number;
}

/**
 * Worker state, from its own report when there is one, else from the server's
 * poller list:
 * - stale: report older than `staleAfterMs`, or (no report) last poll older than that
 * - full: in-flight work at a known configured maximum
 * - busy: any in-flight work
 * - idle: polling, nothing in flight
 * - polling: server view only, seen recently, load unknown
 */
export const deriveWorkerState = ({
  report,
  lastPollAt,
  now,
  staleAfterMs,
}: DeriveStateInput): SwarmWorkerState => {
  if (report) {
    if (now - report.reportedAt > staleAfterMs) return 'stale';
    const { numInFlightActivities, numInFlightWorkflowActivations } = report.status;
    const { maxActivities, maxWorkflowTasks } = report.slots;
    if (
      (maxActivities !== undefined &&
        maxActivities > 0 &&
        numInFlightActivities >= maxActivities) ||
      (maxWorkflowTasks !== undefined &&
        maxWorkflowTasks > 0 &&
        numInFlightWorkflowActivations >= maxWorkflowTasks)
    ) {
      return 'full';
    }
    return numInFlightActivities > 0 || numInFlightWorkflowActivations > 0 ? 'busy' : 'idle';
  }
  if (lastPollAt === undefined || now - lastPollAt > staleAfterMs) return 'stale';
  return 'polling';
};

/** Split the SDK's default identity (`${pid}@${hostname}`); anything else is used whole as the host. */
export const parseIdentity = (identity: string): { host: string; pid?: number } => {
  const match = /^(\d+)@(.+)$/.exec(identity);
  if (match) return { host: match[2]!, pid: Number(match[1]) };
  return { host: identity };
};

/** protobuf Long | number | string → number. */
export const toNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = Number(typeof value === 'string' ? value : String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** google.protobuf.Timestamp → ms epoch. */
export const timestampToMs = (value: unknown): number | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const { seconds, nanos } = value as { seconds?: unknown; nanos?: unknown };
  const s = toNumber(seconds) ?? 0;
  const n = toNumber(nanos) ?? 0;
  if (!s && !n) return undefined;
  return s * 1000 + Math.floor(n / 1_000_000);
};

/** google.protobuf.Duration → ms. */
export const durationToMs = (value: unknown): number | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const { seconds, nanos } = value as { seconds?: unknown; nanos?: unknown };
  return (toNumber(seconds) ?? 0) * 1000 + Math.floor((toNumber(nanos) ?? 0) / 1_000_000);
};

/** Quote a task queue name for a visibility query. */
export const quoteVisibilityValue = (value: string): string =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
