# 15 — Devtools: environment profiles, panel switches, Temporal swarm panel

**Goal:** make `@nl-framework/devtools` safe to turn on outside a laptop, and
add a panel that shows every Temporal worker and task queue the app talks to.
Two parts, built in order:

- **15.1 Profiles and panel switches.** Choose which panels exist in each
  environment, cap what production can expose (read-only, sampled), and keep
  every gate at mount time.
- **15.2 Temporal swarm panel.** Show workers grouped by host, task-queue
  backlog, and recent workflows. It works with no worker changes, and gets
  richer when workers opt in to reporting.

Mockup (sample data): <https://claude.ai/artifact/5MCiFCwKfPLseVvSvi5fRf>.
The "Temporal swarm" and "Module & environments" screens are the targets. The
overview redesign in that mockup is **not** part of this spec.

Ground rules from spec 12 still hold. The dashboard stays one inline HTML page
with no CDN assets. Devtools is off by default. `evaluateGuard`
(`packages/devtools/src/options.ts`) stays the single authority on whether
anything mounts. When disarmed, devtools does no work.

## Context — read first

- `packages/devtools/src/options.ts`: `normalizeDevtoolsOptions`,
  `evaluateGuard`, `isProductionEnvironment`.
- `packages/devtools/src/interfaces/options.ts`: `NaelDevtoolsOptions` /
  `NormalizedDevtoolsOptions` (new options go here, with doc comments in the
  same style).
- `packages/devtools/src/http/registrar.ts`: `mountRoutes` registers every
  route inline. Note `resolveScheduler`, the **optional-peer pattern** (dynamic
  `import()`, defensive `api.resolve`). Temporal follows it exactly.
- `packages/devtools/src/http/api-routes.ts`: instrumentation routes. It also
  holds the only other write route (`DELETE /api/cache/:key`).
- `packages/devtools/src/http/access.ts`: `checkDevtoolsAccess` (loopback and
  Host check, cross-origin refusal, `x-nael-devtools` header on writes).
- `packages/devtools/src/http/dashboard-html.ts`: the tab bar is hard-coded
  (`<button data-tab="perf">…`, lines ~97–108). Tabs must become data-driven.
- `packages/devtools/src/instrumentation/bus.ts` and `http-interceptor.ts`:
  where request capture starts (sampling hooks in here).
- `packages/http/src/registry.ts`: `HttpRouteRegistrationApi.registerRoute`.
  Global HTTP guards already apply to devtools routes unless
  `{ public: true }`. This spec relies on that and adds no guard seam.
- `packages/temporal/src/temporal-client.ts`: `TemporalClient.getClient()`
  (the SDK `Client`, so `client.workflowService.*` and `client.workflow.list`),
  plus `namespace`, `address` and `isConnected`.
- `packages/temporal/src/worker.ts`: `createTemporalWorker` returns a
  `TemporalWorkerHandle` with `worker`, `activities` and `app`.
- `packages/temporal/tests/fakes.ts`: `createFakeClient()` already stubs
  `workflowService`. Extend it rather than adding a second fake.
- SDK (installed 1.27): `Worker.getStatus(): WorkerStatus`
  (`node_modules/@temporalio/worker/lib/worker.d.ts` ~l.149) and
  `WorkflowService.describeTaskQueue` request fields `reportPollers`,
  `reportStats`, `apiMode` (`@temporalio/proto` `root.d.ts`).

---

## 15.1 Profiles and panel switches

### Options (additive; current defaults unchanged)

```ts
export type DevtoolsProfile = 'development' | 'staging' | 'production';

export type DevtoolsPanelId =
  | 'performance' | 'graph' | 'routes' | 'boot'      // introspection, no app data
  | 'requests' | 'orm' | 'errors'                     // captured traffic
  | 'logs' | 'config'                                 // may contain sensitive text
  | 'models'                                          // reads documents
  | 'cache' | 'scheduler'                             // have write actions
  | 'temporal';                                       // 15.2

interface NaelDevtoolsOptions {
  // …existing…
  /** Preset for the options below. Default: derived from NODE_ENV
   *  ('production' → 'production', 'staging' → 'staging', else 'development'). */
  profile?: DevtoolsProfile;
  /** Per-panel override of the profile's set. `false` = routes not mounted, tab not rendered. */
  panels?: Partial<Record<DevtoolsPanelId, boolean>>;
  /** Refuse every non-GET devtools route (scheduler run, cache delete, explain…). */
  readOnly?: boolean;
  /** Fraction of requests (0–1) whose per-request events are captured. Aggregate metrics are not sampled. */
  sampleRate?: number;
  temporal?: DevtoolsTemporalOptions;   // 15.2
}
```

The `profile` only fills in defaults. Explicit options always win.

| Profile | Panels on by default | `readOnly` | `sampleRate` |
|---|---|---|---|
| development | all | false | 1 |
| staging | all except `models` | false | 0.25 |
| production | `performance`, `graph`, `routes`, `boot`, `errors`, `temporal` | **true, cannot be turned off** | 0.05 |

Rules:

1. `evaluateGuard` is unchanged and runs first. `profile: 'production'` does
   **not** arm anything by itself. `NODE_ENV=production` still needs
   `allowInProduction: true`.
2. When the guard arms in production, `readOnly` is forced to `true` even if
   the caller passes `false`, and the forced setting is logged once. Also, at
   mount, refuse to turn on `logs`, `config` or `models` in production unless
   `allowSensitiveInProduction: true` is also set. In that case log a warning
   per panel. (This is a deliberate second key. It gets one new option, with
   the same doc-comment tone as `allowInProduction`.)
3. `sampleRate` is clamped to [0, 1], and a non-number falls back to the
   profile value. *As built:* the decision is a hash of the request id, made
   on the bus, so every event of one request gets the same answer with no
   shared state, and GraphQL, ORM and log events need no interceptor changes.
   An unsampled request records no request, step, query or log events.
   Its **exceptions are still kept, with the request id removed**, because
   in production the error explorer would otherwise see only 5% of errors.
   `MetricsCollector` aggregates see every request.
4. `readOnly` is enforced in one place: a wrapper around
   `api.registerRoute` inside `mountRoutes` that **does not register**
   non-GET routes when read-only. They 404 rather than 403, so their
   existence isn't advertised. Don't add per-route checks.

### Panel registry (internal refactor)

Replace the inline route list in `registrar.ts` with descriptors:

```ts
// packages/devtools/src/panels/types.ts
interface DevtoolsPanel {
  id: DevtoolsPanelId;
  title: string;                        // tab label
  risk: 'safe' | 'sampled' | 'sensitive' | 'data' | 'writes';
  mount(ctx: PanelMountContext): void | Promise<void>;   // registers its routes
}
```

- Panels live under `src/panels/` (as built: grouped into
  `instrumentation.ts`, `introspection.ts` and `temporal/`). Move code; don't
  rewrite it.
  `mountRoutes` becomes: resolve options → guard → build context → for each
  enabled panel, `mount`. Shared routes (the dashboard HTML, `/api/metrics`,
  the SSE streams) stay in `mountRoutes`.
- A disabled panel registers **no routes** and installs **no observers** (for
  example, `orm` off means no `registerQueryObserver`). This is the
  zero-cost guarantee, extended to individual panels.
- New `GET {basePath}/api/panels` returns
  `{ profile, readOnly, sampleRate, panels: [{ id, title, risk }] }` for the
  enabled set only.
- `dashboard-html.ts` builds the tab bar from `/api/panels` at load. It keeps
  the tab bodies it already has and hides those whose id isn't listed. Map
  the old tab ids (`perf` → `performance`) in one table. Show a small
  header badge: `profile · read-only · sampled 5%`.
- Keep the startup log line (`dashboard mounted at …`) listing the panels
  actually mounted.

### Access outside localhost

Nothing new here, but document it in the README. Off loopback you need
`allowRemote: true`, and the routes are then protected by the app's **global
HTTP guards** (for example the `@nl-framework/rbac` / auth guard). Devtools
routes must stay non-`public`. Add a test that asserts no devtools route is
registered with `public: true`.

### 15.1 Acceptance

- Defaults are unchanged for current users. With no new options in
  development, every existing tab and route is present. All existing devtools
  tests pass unmodified, except changes to tab-bar string assertions.
- With `NODE_ENV=production` and `allowInProduction: true`:
  - `POST /scheduler/:job/run` and `DELETE /cache/:key` return 404.
  - `logs`, `config` and `models` aren't mounted.
  - `/api/panels` matches the table.
  - Passing `readOnly: false` still gives read-only, and the forced setting
    is logged.
- `panels: { orm: false }` means no ORM routes, no query observer registered
  and no ORM tab.
- With `sampleRate: 0`, a request produces no `request:*`, `step` or `log`
  events with its id, while `/api/metrics` still counts it. Sampling is
  deterministic per request id (hash), so the tests need no RNG.

---

## 15.2 Temporal swarm panel

### Where the data comes from (three tiers; each works without the next)

| Tier | Source | Needs | Gives |
|---|---|---|---|
| **A. Server view** | `workflowService.describeTaskQueue` via the app's `TemporalClient` | App imports `TemporalModule`, plus a list of task queues | Pollers per queue (identity, last poll time, rate) and backlog / schedule-to-start figures |
| **B. Worker reports** | `Worker.getStatus()` + worker options, published by a reporter in each worker process | Worker opts in (`telemetry` option) | In-flight vs max slots, cached workflows, poller state, build id, registered activities, host CPU and memory |
| **C. Visibility** | `client.workflow.list({ query })` | Visibility store (standard) | Recent and failed workflows per queue |

The dashboard merges A and B by **worker identity**. A worker with only tier
A data shows its poll status (polling or stale) and rate. Tier B adds slots
and busy/idle/full.

### Tier A — server view (devtools side)

`temporal` becomes an **optional peer** of devtools (add it to
`peerDependencies` and `peerDependenciesMeta.optional`, plus tsconfig
references, the same as `scheduler`). `resolveTemporal(api)` dynamically
imports `@nl-framework/temporal` and resolves `TemporalClient` defensively.
If it's missing, the panel isn't mounted and its tab doesn't render.

```ts
interface DevtoolsTemporalOptions {
  /** Task queues to describe. Temporal has no "list task queues" API, so this
   *  is required for tier A. Queues named in tier-B reports are added automatically. */
  taskQueues?: string[];
  /** Server polling interval, shared by all dashboard viewers. Default 5000, minimum 2000. */
  pollIntervalMs?: number;
  /** Poller older than this is "stale". Default 60_000. */
  staleAfterMs?: number;
  /** Show workflow ids/types from visibility (tier C). Default: on except in the production profile. */
  listWorkflows?: boolean;
  /** Base URL of the Temporal Web UI, for deep links. Omit to hide the links. */
  uiUrl?: string;
  /** Where to read tier-B reports from (see below). Default: the in-process registry only. */
  reportSource?: WorkerReportSource;
}
```

`TemporalSwarmMonitor` (in `src/panels/temporal/monitor.ts`):

- For each queue, call `describeTaskQueue` for **both** `taskQueueType`
  WORKFLOW and ACTIVITY with `reportPollers: true`, and with stats requested.
- **Spike result (done 2026-12-08, Temporal CLI dev server, SDK 1.27):** the
  default mode with `taskQueueType` and `reportStats: true` returns `stats`
  (`approximateBacklogCount` as a Long, `approximateBacklogAge` as a Duration,
  `tasksAddRate`, `tasksDispatchRate`) plus `pollers`. ENHANCED mode and
  `includeTaskQueueStatus` are deprecated, so they aren't used. When a server
  returns no `stats`, the columns show "—".
- Poll only while someone is watching. Start the loop when the first SSE
  subscriber to `/api/temporal/stream` connects, and stop it 30 s after the
  last one leaves. A plain `GET /api/temporal` serves the cached snapshot,
  and refreshes it if it's older than `pollIntervalMs`, with concurrent
  callers sharing one refresh. With no viewer, the panel costs zero Temporal
  calls.
- Calls go through `TemporalClient.getClient()`. A connection error sets
  `connected: false` in the snapshot and isn't thrown. `TemporalClient`
  already reconnects on the next call.
- Parse the identity: the SDK default is `${pid}@${hostname}`, which splits
  into `host` and `pid`. Any other identity is used whole as the host label.
  Tier B sets its own identity, so the two always join.

### Tier B — worker reports (temporal side)

The temporal package must **not** depend on devtools. Add the reporter to
`@nl-framework/temporal/worker`:

```ts
interface TemporalWorkerOptions {
  // …existing…
  /** Publish this worker's status for dashboards. Off by default. */
  telemetry?: false | {
    sink: WorkerReportSink;        // where to publish
    intervalMs?: number;           // default 5000
  };
}

interface WorkerReport {
  identity: string;                // the worker's actual identity (worker.options.identity)
  host: string; pid: number;
  namespace: string; taskQueue: string;
  buildId?: string;
  startedAt: number; reportedAt: number;
  status: WorkerStatus;            // verbatim from worker.getStatus()
  slots: { maxWorkflowTasks?: number; maxActivities?: number };  // undefined when a tuner is used
  activities: string[];            // names only (Object.keys of the activity map)
  process: { rssBytes: number; cpuPercent?: number };
}

interface WorkerReportSink {
  publish(report: WorkerReport, ttlMs: number): Promise<void>;
  remove?(identity: string): Promise<void>;
}
interface WorkerReportSource {
  list(): Promise<WorkerReport[]>;
}
```

- `createTemporalWorker` starts a timer when `run()` starts and clears it in
  the existing `finally`. That's also where it calls `sink.remove`, best
  effort. The timer is `unref()`'d. A failed publish logs once per minute,
  not on every tick.
- The TTL is `3 × intervalMs`, so a worker whose reports have expired shows
  as **no heartbeat**.
- The report carries **no workflow or activity payloads, args, results or
  env**: only counts, names and process stats. A test asserts the exact key
  set.

Two sinks ship with it:

1. `inProcessWorkerReports`: a module-level registry (sink and source in
   one) for apps that run a worker inside the API process (common in
   development). Devtools reads it by default when `reportSource` is unset.
   It's exported from `@nl-framework/temporal` (not `/worker`), so devtools
   can import it without loading the native worker.
2. `cacheStoreWorkerReports(store: CacheStore, { prefix = 'nael:temporal:workers:' })`:
   uses core's `CacheStore` (Redis in multi-host setups). `CacheStore` has only
   `get`/`set`/`delete`/`reset` (`packages/core/src/cache/cache-store.ts`), so
   there's no prefix scan:
   - Each report goes to `${prefix}${identity}` with `set(…, { ttl })`.
   - An index key `${prefix}__index` holds `identity → lastSeen`, rewritten
     on every publish with a TTL of `3 × intervalMs`.
   - `list()` reads the index, `get`s each id, and drops ids whose report has
     expired.
   - Two workers writing the index at once can lose one entry. This is
     accepted: each worker re-adds itself on its next tick, so the gap lasts
     at most one interval. Say so in a code comment.
   - Don't add a new runtime dependency or an atomic-ops method to
     `CacheStore`.

Derived state per worker (computed in devtools, one pure function, unit
tested):

| State | Rule |
|---|---|
| `stale` | Tier B report expired, **or** no tier B and the poller's last access is older than `staleAfterMs` |
| `full` | `numInFlightActivities >= slots.maxActivities` or `numInFlightWorkflowActivations >= slots.maxWorkflowTasks` (skipped when the max is unknown) |
| `busy` | Any in-flight work > 0 |
| `idle` | Polling, nothing in flight |
| `polling` | Tier A only (no report): seen recently, load unknown |

### Tier C — recent workflows

`client.workflow.list({ query: \`TaskQueue="${q}"\`, pageSize })`, newest
first, capped at 20 per queue. It returns `workflowId`, `type`, `status`,
`startTime` and `closeTime` only, never memo, search attributes or payloads.
Quote and escape `q`. Accept only queue names from the configured or
reported set, never free text from the query string. Off when
`listWorkflows` is false, because workflow ids often embed customer or
order identifiers.

### API (all GET, under the basePath and existing access checks)

| Route | Returns |
|---|---|
| `GET /api/temporal` | `{ connected, address, namespace, generatedAt, queues: QueueSummary[], hosts: { host, cpu?, rss?, workers: WorkerView[] }[], totals }` |
| `GET /api/temporal/workers/:identity` | One `WorkerView`, with the full report when available |
| `GET /api/temporal/workflows?queue=&limit=` | Tier C list (404 when disabled) |
| `GET /api/temporal/stream` | SSE: a `temporal` event with the snapshot each refresh |

There are no write routes in this spec. Signal, terminate and reset are out of
scope. "Open in Temporal UI" is a link built from `uiUrl` (namespace,
workflow id or task queue), shown only when `uiUrl` is set.

### Dashboard tab

Build to the mockup's "Temporal swarm" screen, in the existing vanilla inline
JS of `dashboard-html.ts`:

- A task-queue filter.
- Total tiles.
- Host cards made of worker squares (`<button>` elements, colour and label
  per state, keyboard focusable).
- A detail side panel for the selected worker.
- The task-queue table and the recent-workflows list.

When tier B is absent for a worker, show "load unknown: enable worker
telemetry" in the detail panel with the one-line option, instead of zeros.

### 15.2 Acceptance

- Without `@nl-framework/temporal` installed, devtools builds, mounts and
  passes its tests, and `/api/panels` has no `temporal` entry.
- With the fake client (extend `createFakeClient().workflowService` with
  `describeTaskQueue` returning pollers and stats):
  - The snapshot groups pollers by host.
  - A poller older than `staleAfterMs` is `stale`.
  - A connection error gives `connected: false` and a 200 response.
  - With no SSE subscriber, no `describeTaskQueue` calls happen between
    GETs inside `pollIntervalMs`. Concurrent GETs share one refresh.
- Worker reporter (temporal package; use a fake `Worker` that exposes
  `getStatus`):
  - It publishes on its interval, with the TTL `3 × intervalMs`.
  - It stops and removes itself on shutdown.
  - The report key set is exact (no payloads).
  - A failing sink doesn't crash the worker.
- `cacheStoreWorkerReports` round-trips through `InMemoryCacheStore`, and
  expired entries drop out of `list()`.
- A worker with an in-process report and a poller entry for the same identity
  appears **once**, with merged data.
- The derived-state function has table tests covering every row above,
  including an unknown max slots value.
- `listWorkflows: false` makes the workflows route 404, and the production
  profile defaults it to false.
- Real-server check: extend `packages/temporal/tests/integration/e2e.ts`. It
  runs against an ephemeral dev server and is skipped without the `temporal`
  CLI (`integration.test.ts`). Start a worker with `telemetry: { sink:
  inProcessWorkerReports }`, then assert that:
  - its report appears with the worker's real identity;
  - a raw `describeTaskQueue` lists a poller with that identity, so the
    join key is proven against a real server.

---

## Non-goals (for later specs)

- The overview redesign in the mockup (KPI tiles, module health list).
- A public "third-party panel" plugin API. Panels stay internal, and optional
  integrations use the optional-peer pattern.
- Workflow actions from the dashboard (signal, cancel, terminate, reset).
- Long-term storage or history. Everything stays in memory, in ring buffers
  or the latest snapshot.
- Worker telemetry over HTTP push. The cache-store sink covers multi-host
  setups without opening a network path into the API.

## Docs

- `packages/devtools/README.md`: Profiles section (the table above),
  production rules, and the Temporal panel with setup for each tier.
- `packages/temporal/README.md`: the `telemetry` worker option and both sinks.
- `docs-site`: a stub page for the Temporal panel.
