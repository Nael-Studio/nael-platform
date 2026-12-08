import type { ClassType, Token } from '@nl-framework/core';

export interface NaelDevtoolsOptions {
  /**
   * Master switch. Defaults to `false` — when off, the plugin registers no
   * routes and mounts nothing. Turn on only in non-production environments.
   */
  enabled?: boolean;
  /**
   * Escape hatch to allow arming while `NODE_ENV === 'production'`. Defaults to
   * `false`; leaving it false means the dashboard can never be reachable in a
   * production deployment even if `enabled` is accidentally true. Setting it
   * true logs a loud warning.
   */
  allowInProduction?: boolean;
  /**
   * Serve the dashboard to non-loopback clients and on any `Host`. Defaults to
   * `false`: only requests from 127.0.0.1/::1 addressed to `localhost`,
   * `127.0.0.1`, `[::1]` or `*.localhost` are answered, even though the HTTP
   * server binds every interface. Turn on only behind your own auth (global
   * HTTP guards also apply to devtools routes).
   */
  allowRemote?: boolean;
  /** Base path the dashboard + JSON API mount under. Defaults to `/__nael`. */
  basePath?: string;
  /** Title shown in the dashboard shell. Defaults to `Nael DevTools`. */
  title?: string;
  /** Size of the performance ring buffer (samples retained). Defaults to 2000. */
  maxSamples?: number;
  /** SSE push interval for live metrics, in ms. Defaults to 2000. */
  streamIntervalMs?: number;
  /**
   * Per-type instrumentation ring-buffer capacities for the request debugger.
   * Defaults: 500 requests / 4000 steps / 2000 queries / 500 exceptions /
   * 5000 logs / 2000 cache events.
   */
  bufferSizes?: Partial<DevtoolsBufferSizes>;
  /**
   * Extra key substrings whose values are redacted in the Config panel (and any
   * future body capture), on top of the built-in set (`password`, `token`,
   * `secret`, `authorization`, …). Matched case-insensitively as substrings.
   */
  redactKeys?: string[];
  /**
   * Opt in to reading ONE document per model (and live collection stats) for the
   * Models tab's *sampled schema* view. Off by default — it touches the database.
   */
  sampleDocuments?: boolean;
  /**
   * Preset for `panels`, `readOnly` and `sampleRate`. Defaults from `NODE_ENV`:
   * `production` → `'production'`, `staging` → `'staging'`, anything else →
   * `'development'`. A profile never arms the dashboard by itself — `enabled`
   * and (in production) `allowInProduction` still decide that.
   */
  profile?: DevtoolsProfile;
  /**
   * Per-panel override of the profile's set. A panel set to `false` mounts no
   * routes, installs no observers and renders no tab.
   */
  panels?: Partial<Record<DevtoolsPanelId, boolean>>;
  /**
   * Refuse every state-changing devtools route (scheduler "Run now", cache
   * delete, …): they are not registered at all. Always forced on when the
   * dashboard is armed with `NODE_ENV=production`.
   */
  readOnly?: boolean;
  /**
   * Fraction of requests (0–1) whose per-request events (timeline, queries,
   * logs) are captured. Aggregate performance metrics see every request, and
   * exceptions are always kept. Defaults from the profile.
   */
  sampleRate?: number;
  /**
   * Second key for the panels that can show sensitive text or data (`logs`,
   * `config`, `models`) when armed in production. Without it they are refused
   * at mount even if `panels` turns them on. Defaults to `false`.
   */
  allowSensitiveInProduction?: boolean;
  /** Temporal swarm panel settings (needs `@nl-framework/temporal`). */
  temporal?: DevtoolsTemporalOptions;
}

export type DevtoolsProfile = 'development' | 'staging' | 'production';

export type DevtoolsPanelId =
  | 'performance'
  | 'graph'
  | 'routes'
  | 'boot'
  | 'requests'
  | 'orm'
  | 'errors'
  | 'logs'
  | 'config'
  | 'models'
  | 'cache'
  | 'scheduler'
  | 'temporal';

/** Where the Temporal panel reads worker reports from (structurally matches `@nl-framework/temporal`). */
export interface DevtoolsWorkerReportSource {
  list(): Promise<unknown[]>;
}

export interface DevtoolsTemporalOptions {
  /**
   * Task queues to describe on the Temporal server. Temporal has no "list task
   * queues" API, so name them here; queues seen in worker reports are added
   * automatically.
   */
  taskQueues?: string[];
  /** Server polling interval shared by all dashboard viewers. Default 5000, minimum 2000. */
  pollIntervalMs?: number;
  /** A poller (or worker report) older than this is shown as stale. Default 60000. */
  staleAfterMs?: number;
  /**
   * Show recent workflow ids/types from Temporal visibility. Defaults to on,
   * except in the `production` profile (workflow ids often embed customer data).
   */
  listWorkflows?: boolean;
  /** Base URL of the Temporal Web UI, used for deep links. Omit to hide them. */
  uiUrl?: string;
  /**
   * Where to read worker telemetry reports. Defaults to the in-process registry
   * (`inProcessWorkerReports` from `@nl-framework/temporal`).
   */
  reportSource?: DevtoolsWorkerReportSource;
}

export interface NormalizedTemporalOptions {
  taskQueues: string[];
  pollIntervalMs: number;
  staleAfterMs: number;
  listWorkflows: boolean;
  uiUrl?: string;
  reportSource?: DevtoolsWorkerReportSource;
}

export interface DevtoolsBufferSizes {
  requests: number;
  steps: number;
  queries: number;
  exceptions: number;
  logs: number;
  cache: number;
}

export interface NormalizedDevtoolsOptions {
  enabled: boolean;
  allowInProduction: boolean;
  allowRemote: boolean;
  basePath: string;
  title: string;
  maxSamples: number;
  streamIntervalMs: number;
  bufferSizes: Partial<DevtoolsBufferSizes>;
  redactKeys: string[];
  sampleDocuments: boolean;
  profile: DevtoolsProfile;
  /** Every panel id → whether it is enabled (profile defaults merged with `panels`). */
  panels: Record<DevtoolsPanelId, boolean>;
  readOnly: boolean;
  sampleRate: number;
  allowSensitiveInProduction: boolean;
  temporal: NormalizedTemporalOptions;
}

export interface NaelDevtoolsOptionsFactory {
  createDevtoolsOptions(): NaelDevtoolsOptions | Promise<NaelDevtoolsOptions>;
}

export interface NaelDevtoolsAsyncOptions {
  imports?: ClassType[];
  inject?: Token[];
  useFactory?: (...args: unknown[]) => NaelDevtoolsOptions | Promise<NaelDevtoolsOptions>;
  useClass?: ClassType<NaelDevtoolsOptionsFactory>;
  useExisting?: ClassType<NaelDevtoolsOptionsFactory>;
}
