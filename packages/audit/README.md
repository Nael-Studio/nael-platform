# @nl-framework/audit

An append-only audit (activity) log for nl-framework applications:

- `AuditService.record()` and a query API (actor, action, target, scope, outcome, time range; cursor or page pagination).
- Automatic capture of **GraphQL mutations** and **non-GET HTTP handlers** through global interceptors, each opt-in.
- `@Audit()` / `@NoAudit()` per handler, and an **action catalog** with a policy for unknown actions.
- Actor resolution through `getAuthPrincipal` from `@nl-framework/auth` — never a caller-settable `context.user`.
- Client IP from the socket address (`X-Forwarded-For` only with `trustProxy`), one **correlation id** per request.
- **Redaction**: recursive key deny-list, credential-shaped value detection, depth/array/string caps and a byte cap.
- Outcomes `SUCCESS`, `FAILURE`, `DENIED`.
- Pluggable `AuditStore`: MongoDB (via `@nl-framework/orm`, TTL-index retention) and in-memory.
- Writes never break the request: a failed write is logged, not thrown.

## Install

```bash
bun add @nl-framework/audit
```

Peer dependencies: `@nl-framework/core`, `logger`, `http`, `graphql`, `auth`, `orm`.

## Quick start

```ts
import { Module } from '@nl-framework/core';
import { OrmModule, createMongoDriver } from '@nl-framework/orm';
import { AuditModule } from '@nl-framework/audit';
import { mongoAuditStore } from '@nl-framework/audit/mongo';

@Module({
  imports: [
    OrmModule.forRoot({ driver: createMongoDriver({ uri: process.env.MONGO_URI!, dbName: 'app' }) }),
    AuditModule.forRoot({
      store: mongoAuditStore(),          // or an AuditStore instance; default: in-memory (warns)
      graphql: true,                     // record every top-level mutation
      http: true,                        // record POST/PUT/PATCH/DELETE handlers
      retention: { days: 400 },          // expiresAt + Mongo TTL index
      trustProxy: 1,                     // behind exactly one reverse proxy
    }),
  ],
})
export class AppModule {}
```

`forRootAsync({ imports, inject, useFactory })` takes the same options from DI.

## Recording explicitly

```ts
@Injectable()
class TokenService {
  constructor(private readonly audit: AuditService) {}

  async rotate(user: User, tokenId: string) {
    // ...
    await this.audit.record({
      action: 'token.rotate',
      actor: { id: user.id, email: user.email },
      target: { type: 'Token', id: tokenId },
      scope: { type: 'project', id: user.projectId },
      severity: 'SECURITY',
      payload: { tokenId, secret: newSecret }, // `secret` is redacted
    });
  }
}
```

`record()` resolves to the stored event, or `null` if the event was dropped (catalog
policy) or the write failed. It never rejects.

## Querying

```ts
const page = await audit.query({ scopeId: 'p1', outcome: AuditOutcome.DENIED, limit: 50 });
const next = await audit.query({ scopeId: 'p1', cursor: page.nextCursor });  // keyset cursor
const numbered = await audit.query({ actorId: 'u1', page: 2, limit: 20 });   // page + total
```

Filters: `actorId`, `action` (one or many), `actionPrefix`, `targetType`, `targetId`,
`scopeId`, `scopeType`, `outcome` (one or many), `category`, `severity`, `source`,
`correlationId`, `from`, `to`. Results are newest first; `limit` defaults to 50, max 500.

## Automatic capture

| Option | Records | Opt-in on a read |
| --- | --- | --- |
| `graphql: true` | top-level mutation fields (`{ mutations: false }` → `@Audit()` only) | `@Audit()` on a query |
| `http: true` | `POST`, `PUT`, `PATCH`, `DELETE` (`{ methods: [...] }`) | `@Audit()` on a GET |

```ts
@Audit({
  action: 'member.add',
  target: { type: 'Member', id: 'input.userId', name: 'result.name' },  // dotted paths, or functions
  scope: (ctx) => ({ type: 'project', id: (ctx.args.input as AddMemberInput).projectId }),
  payload: 'summary',   // 'full' | 'summary' | 'none'
  category: 'MEMBERSHIP',
  severity: 'SECURITY',
})
@Mutation(() => Member)
addMember(@Arg('input') input: AddMemberInput) { ... }

@NoAudit()
@Mutation(() => Boolean)
markNotificationRead() { ... }
```

Paths are read from the GraphQL args, or from `{ params, query, body }` for HTTP;
prefix with `result.` to read the handler's return value. Without a target spec the
id is taken from `id` / `input.id` / `params.id` / `body.id` / `result.id`, and the
name from `name` / `displayName` / `title` / `key`.

HTTP action names default to `Controller.handler`, GraphQL to the field name. Routes
registered with `registerRouteHandler` (including the GraphQL endpoint the platform
mounts) are skipped unless `http.includeCustomRoutes` is set, so a GraphQL mutation is
not recorded twice.

### Outcomes and denied calls

- A thrown error is `FAILURE`; one carrying 401/403 (`HttpException`, `GraphQLError`
  with `extensions.http.status` or `FORBIDDEN`/`UNAUTHENTICATED` codes) is `DENIED`.
- A returned HTTP `Response` with 401/403 is `DENIED`, any other 4xx/5xx `FAILURE`.
- **Guards run before interceptors**, so a guard refusal never reaches the capture
  interceptor. Wrap the guard to record it:

```ts
registerGraphqlGuard(withAuditOnDenied(PermissionsGuard));
registerHttpGuard(withAuditOnDenied(PermissionsGuard));
@UseGuards(withAuditOnDenied(AdminGuard, { severity: 'SECURITY' }))
```

  The decision passes through unchanged. A denied call keeps only a `summary` payload.

### Action catalog

```ts
AuditModule.forRoot({
  graphql: true,
  catalog: {
    unknownActions: 'default', // 'allow' (default) | 'default' → `uncatalogued.<name>` | 'refuse'
    actions: [
      { action: 'member.add', operations: ['addMember'], label: 'Added a member', category: 'MEMBERSHIP', severity: 'SECURITY', target: 'Member' },
      { action: 'token.create', operations: ['createToken'], payload: 'none' },
      { action: 'notification.read', operations: ['markNotificationRead'], capture: false },
    ],
  },
});
```

`operations` maps GraphQL field names or HTTP `Controller.handler` keys to an action.
`@Audit()` options win over the entry's defaults. Under `refuse`, an unknown action is
dropped and logged once.

### Enrichment

`enrich(input, ctx)` runs last for captured events — resolve a scope with a database
lookup, rename, or return `false` to drop. If it throws, the unenriched event is kept.

## Actor, client IP and correlation id

- The actor comes from `getAuthPrincipal()` (the session the auth guard/middleware
  stored). `mapActor(principal)` customises the mapping; it never sees `context.user`.
  No session → `{ kind: 'anonymous' }`. Explicit `record()` without an actor → `system`.
- `clientIp` is the socket address recorded by `HttpApplication` (`getClientAddress`).
  With `trustProxy: true` (one trusted proxy) the right-most `X-Forwarded-For` entry is
  used; with a number `n`, the entry `n` hops from the right. Entries further left are
  client-supplied and are not trusted. GraphQL run in-process (`execute()`) has no
  socket, so no IP.
- One `correlationId` per request, shared by every event in it (parked on the GraphQL
  context and the ambient `RequestContext`). An inbound `x-request-id` is used only when
  `trustRequestId` (default: `false`) is set and it is a short safe token.
  `getAuditCorrelationId(ctx?)` returns it for your own code.

## Redaction

Applied to `payload`, `metadata` and `changes` before anything is stored:

1. Keys containing any of `DEFAULT_REDACT_KEYS` (password, secret, token, authorization,
   apikey, accesskey, privatekey, credential, connectionstring, dsn, cookie, jwt,
   certificate, …) and keys exactly equal to `DEFAULT_REDACT_EXACT_KEYS` (`pat`, `key`,
   `pass`, `cert`, …). Short names are exact-match so `projectKey` survives.
2. Credential-shaped values: `Bearer …`, JWTs, PEM blocks, GitHub/Slack/OpenAI/AWS key
   prefixes, opaque tokens of 40+ characters; credentials inside URIs are masked.
3. Caps: depth 6, 25 array items, 512-char strings — anything cut is flagged
   `_truncated: true`.
4. A total byte cap (8 KiB): over it the payload becomes its scalar summary, then a note.

Configure with `redaction: { extraKeys, keys, exactKeys, detectCredentials, maxDepth,
maxArrayLength, maxStringLength, maxBytes }`. The helpers (`redact`, `redactPayload`,
`summarizePayload`, `isSensitiveKey`, `looksLikeCredential`, `createRedactor`) are
exported for reuse.

## Stores

```ts
interface AuditStore {
  init?(): Promise<void>;
  save(event: AuditEvent): Promise<void>;
  query(query: AuditQuery): Promise<AuditPage>;
  findById?(id: string): Promise<AuditEvent | null>;
}
```

- `InMemoryAuditStore` — tests and development; same query semantics, honours `expiresAt`.
- `MongoAuditStore` (`@nl-framework/audit/mongo`) — `mongoAuditStore({ connectionName?, collection?, ensureIndexes? })`
  injects the ORM database token. The `AuditEventDocument` model declares its indexes
  with `@Index` (feed indexes ending in `occurredAt`, plus a TTL index on `expiresAt`);
  `init()` ensures them, and `OrmModule` with `autoIndex` creates them too. Writes go to
  the collection directly, so the ORM write notifier never sees the audit log's own writes.

### Retention

`retention: { days }` stamps each event with `expiresAt`; MongoDB's TTL monitor deletes
it after that time (within about a minute). No timers run in the application. Pass
`expiresAt: null` to `record()` to keep an event forever. Note that some Mongo-compatible
services (e.g. Azure Cosmos DB's Mongo API) implement TTL differently; there, add your
own sweep on `expiresAt`.

## Failure isolation

Recording never fails the request: store errors, enrich/resolver errors and logger errors
are caught and logged. Writes are awaited before the response by default
(`awaitWrites: true`); set it to `false` to write in the background.
