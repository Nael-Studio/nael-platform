# @nl-framework/devtools

A self-contained, non-production debugging dashboard for Nael apps — live metrics,
a dependency graph, model introspection, and a **per-request debugger**. Fully
inline (no CDN assets); everything sits behind a fail-safe production guard.

## Installation

```bash
bun add -D @nl-framework/devtools
```

## Quick start

```ts
import { NaelDevtoolsModule } from '@nl-framework/devtools';

@Module({
  imports: [
    NaelDevtoolsModule.forRoot({
      // Opt in explicitly: Bun does not set NODE_ENV, so `!== 'production'`
      // would also be true on a server that forgot to set it.
      enabled: process.env.NODE_ENV === 'development',
      // basePath defaults to /__nael
    }),
  ],
})
export class AppModule {}
```

Open `http://localhost:<port>/__nael`.

## Production guard

The dashboard is **disabled by default** and **blocked when `NODE_ENV=production`**
unless you explicitly set `allowInProduction: true` (which logs a loud warning).
When disarmed, the instrumentation bus `emit(...)` calls are a single boolean check
away from a no-op, so there is effectively zero overhead.

## Profiles and panel switches

`profile` presets which panels exist, whether writes are allowed and how many
requests the debugger captures. It defaults from `NODE_ENV` (`production` →
`production`, `staging` → `staging`, anything else → `development`). Explicit
options always win.

| Profile | Panels on by default | `readOnly` | `sampleRate` |
|---|---|---|---|
| `development` | all | `false` | `1` |
| `staging` | all except `models` | `false` | `0.25` |
| `production` | `performance`, `graph`, `routes`, `boot`, `errors`, `temporal` | `true` (forced) | `0.05` |

```ts
NaelDevtoolsModule.forRootAsync({
  inject: [ConfigService],
  useFactory: (config: ConfigService) => ({
    enabled: config.get('DEVTOOLS_ENABLED'),
    allowInProduction: true,          // still required with NODE_ENV=production
    panels: { requests: true },       // turn one on (or off) on top of the profile
    sampleRate: 0.1,
    temporal: { taskQueues: ['orders-sync', 'payments'] },
  }),
});
```

- A panel set to `false` registers no routes, installs no observers and shows
  no tab. `GET /__nael/api/panels` lists what is mounted.
- `readOnly` removes the state-changing routes (scheduler "Run now", cache
  delete) at registration, so they answer 404.
- `sampleRate` (0–1) applies to the per-request debugger only: one decision per
  request id, so a request's timeline, queries and logs stay together.
  Performance metrics see every request, and exceptions are always kept.
- **In production** (`NODE_ENV=production` with `allowInProduction`):
  `readOnly` is forced on, and `logs`, `config` and `models` are refused unless
  you also set `allowSensitiveInProduction: true`. Each limit applied is logged
  at startup.

## Access control

Even when armed, the dashboard and its API only answer **loopback clients**
(127.0.0.1 / ::1) that address the server by a local `Host` (`localhost`,
`127.0.0.1`, `[::1]`, `*.localhost`), so it stays off the network although the
HTTP server binds every interface, and DNS-rebinding pages can't read it.
Cross-origin requests are refused, and state-changing calls (run a job, clear a
cache key) must carry the `x-nael-devtools` header, which the dashboard sends.

To reach it from another machine (a shared dev box, a container), set
`allowRemote: true` and protect it yourself: global HTTP guards registered with
`registerHttpGuard` also run on devtools routes.

## Tabs

- **Performance** — live p50/p95/p99 per operation over SSE.
- **Requests** — the per-request debugger. Lists recent HTTP/GraphQL/message
  requests; click one for a timeline that interleaves pipeline steps, ORM queries
  (filter shape only), log lines, and exceptions — plus an N+1 smell flag.
- **ORM queries** — slowest reads and per-collection roll-ups. Requires a
  `QueryObserver`-instrumented connection (devtools registers one automatically).
- **Errors** — exceptions grouped by type + first stack frame.
- **Logs** — a live log tail with level/context and request-id click-through.
- **Dependency graph** / **Data models** — module/provider graph and `@Document`
  introspection.
- **Routes**, **Cache**, **Scheduler**, **Boot**, **Config** — route catalog,
  cache hit/miss, scheduler jobs, boot timings and the redacted config tree.
- **Temporal** — the worker swarm (below).

## Temporal panel

Install `@nl-framework/temporal` (an optional peer) and import `TemporalModule`;
the panel appears when a `TemporalClient` can be resolved. It combines three
sources, each working without the next:

1. **Server view, no worker changes.** For each task queue in
   `temporal.taskQueues` the panel calls `DescribeTaskQueue` (workflow and
   activity types, with stats) for the workers polling it and the backlog,
   backlog age and dispatch rate. Temporal has no "list task queues" call, so
   name your queues. The server is only polled while someone has the tab open.
2. **Worker reports, opt in.** Give each worker `telemetry: { sink }` (see the
   temporal README) and the panel shows its slots in use, in-flight work,
   cached workflows, build id, activities and process CPU/memory. A worker in
   the same process is read from `inProcessWorkerReports` automatically; for
   separate processes use `cacheStoreWorkerReports(redisStore)` in the workers
   and pass the same store as `temporal.reportSource`.
3. **Recent workflows** per queue from visibility (ids, types, status only).
   Off by default in the production profile (`temporal.listWorkflows`), since
   workflow ids often carry customer identifiers.

Worker states: **busy**, **idle**, **slots full**, **no heartbeat** (report or
last poll older than `staleAfterMs`), and **polling** (server view only, load
unknown).

| `temporal` option | Default | Notes |
|---|---|---|
| `taskQueues` | `[]` | Queues to describe; queues named in worker reports are added. |
| `pollIntervalMs` | `5000` | Shared by all viewers; minimum 2000. |
| `staleAfterMs` | `60000` | When a worker counts as gone. |
| `listWorkflows` | on (off in `production`) | Recent workflows route. |
| `uiUrl` | — | Temporal Web UI base URL for deep links. |
| `reportSource` | in-process registry | Where to read worker reports. |

## How it works

### RequestContext (from `@nl-framework/core`)

A framework-neutral `AsyncLocalStorage` context opened at the top of HTTP, GraphQL,
and message dispatch. It carries a `requestId` (an inbound `x-request-id` header
when present — echoed on the response — otherwise a fresh UUID). The logger appends
`requestId` to structured output automatically when a context is active (opt out
with `includeRequestContext: false`).

```ts
import { RequestContext } from '@nl-framework/core';
RequestContext.id();        // current request id, or undefined
RequestContext.current();   // { requestId, kind, name, startedAt }
```

### Instrumentation bus

Events (`request:start/end`, `step`, `orm:query`, `exception`, `log`, `cache`) fan
out to **bounded per-type ring buffers** (sizes configurable via `bufferSizes`) and
to live SSE subscribers. `GET /api/requests/:id` joins the buffers by `requestId`.

### ORM query instrumentation

The ORM exposes an optional `QueryObserver` (it never depends on devtools). Reads
(`find`/`findOne`/`count`/`aggregate`) report their **filter shape** — keys and
operators only, values redacted (`{ tenantId: '…' }`) — never values.

```ts
OrmModule.forRoot({ driver, observers: [myObserver] }); // devtools registers its own
```

## Options

| Option | Default | Notes |
|--------|---------|-------|
| `enabled` | `false` | Master switch. |
| `allowInProduction` | `false` | Escape hatch; logs a warning. |
| `allowRemote` | `false` | Serve non-loopback clients (protect with global guards). |
| `profile` | from `NODE_ENV` | `development` / `staging` / `production` presets. |
| `panels` | from profile | `{ [panelId]: boolean }` overrides. |
| `readOnly` | from profile | Drop state-changing routes. Forced on in production. |
| `sampleRate` | from profile | Debugger capture rate, 0–1. |
| `allowSensitiveInProduction` | `false` | Second key for `logs`, `config`, `models` in production. |
| `temporal` | see above | Temporal panel settings. |
| `basePath` | `/__nael` | Dashboard + API mount point. |
| `maxSamples` | `2000` | Performance ring-buffer size. |
| `bufferSizes` | see below | Per-type debugger buffers. |

`bufferSizes` defaults: `{ requests: 500, steps: 4000, queries: 2000, exceptions: 500, logs: 5000, cache: 2000 }`.

## License

Apache-2.0
