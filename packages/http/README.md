# @nl-framework/http

HTTP routing primitives for the Nael Framework featuring controllers, route decorators, middleware, and guard integration.

## Installation

```bash
bun add @nl-framework/http
```

Import `reflect-metadata` in your entry point if you haven’t already:

```ts
import 'reflect-metadata';
```

## Highlights

- **Annotation-based routing** – declare controllers, routes, and guards using decorators like `@Controller`, `@Get`, and `@UseGuards`.
- **Request context** – access params, query, headers, and user state through typed handler signatures.
- **Automatic DTO validation** – request bodies annotated with class-validator rules are transformed with `class-transformer`, stripped of unknown properties, and rejected with a structured 400 response when invalid.
- **Auth-friendly** – pair with `@nl-framework/auth` to secure routes using session guards or middleware.

## Quick start

```ts
import { Controller, Get, Post, Body, Param } from '@nl-framework/http';
import { Module } from '@nl-framework/core';
import { bootstrapHttpApplication } from '@nl-framework/platform';
import { IsEmail, IsOptional, IsString } from 'class-validator';

class CreateUserDto {
  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  name?: string;
}

@Controller('/users')
class UsersController {
  private readonly users = new Map<string, { id: string; email: string; name?: string }>();

  @Get('/')
  list() {
    return Array.from(this.users.values());
  }

  @Get('/:id')
  findOne(@Param('id') id: string) {
    return this.users.get(id);
  }

  @Post('/')
  create(@Body() body: CreateUserDto) {
    const id = crypto.randomUUID();
    const user = { id, email: body.email, name: body.name };
    this.users.set(id, user);
    return user;
  }
}

@Module({ controllers: [UsersController] })
class AppModule {}

const app = await bootstrapHttpApplication(AppModule, { port: 3000 });
await app.start();
console.log('HTTP server ready on http://localhost:3000');
```

## Production hardening

All of the following are **opt-in** via `createHttpApplication` options (or the
matching decorators). Existing apps that pass nothing are unaffected.

### File uploads

`multipart/form-data` requests keep their `File` entries (repeated field names
collect into arrays). Inject them with `@UploadedFile` / `@UploadedFiles`:

```ts
import { UploadedFile, UploadedFiles, UploadedFileHandle } from '@nl-framework/http';

@Post('/avatar')
upload(
  @UploadedFile('avatar', { maxSize: 5_000_000, mimeTypes: ['image/png', 'image/jpeg'] })
  file: UploadedFileHandle,
) {
  // file.filename / mimeType / size / arrayBuffer() / stream() / saveTo(path)
  return file.pipeTo(this.storage, `avatars/${file.filename}`); // streams into any @nl-framework/storage adapter
}

@Post('/gallery')
gallery(@UploadedFiles({ maxSize: 5_000_000 }) files: UploadedFileHandle[]) {}
```

Violations throw `PayloadTooLargeException` (413) / `UnsupportedMediaTypeException`
(415); a missing required file throws 400. Pass `{ required: false }` for optional files.

### CORS

```ts
createHttpApplication(AppModule, {
  cors: { origin: ['https://app.example.com'], credentials: true, maxAge: 600 },
  // or `cors: true` to allow any origin
});
```

`origin` accepts a string, a `RegExp`, an array mixing both, or
`(origin) => boolean`. A sandboxed iframe sends `Origin: null`; it is allowed
only when `'null'` is listed (or accepted by your RegExp/function). Preflight
`OPTIONS` is answered with 204 before routing. `credentials: true` combined with
`origin: '*'` throws at config time. (GraphQL served through Apollo's own handler
is not covered — front it with the HTTP app or configure CORS there.)

#### Per-route CORS

`@Cors()` on a controller or handler replaces `http.cors` for those routes
(method wins over class). The global policy adds no headers to them, and a
preflight whose path and `Access-Control-Request-Method` match such a route is
answered from the route's policy. If the route's policy refuses the origin, the
preflight falls through to routing with no CORS headers.

```ts
import { Cors } from '@nl-framework/http';

const extensionCors = {
  origin: [/^https:\/\/[a-z0-9-]+\.gallerycdn\.vsassets\.io$/, 'null'],
  credentials: false,
  headers: ['content-type', 'authorization'],
  maxAge: 86400,
};

@Cors(extensionCors)                  // whole controller: non-credentialed, own origin list
@Controller('/api/ado-extension')
class ExtensionController {
  @Get('/stream')
  @Cors([extensionCors, 'global'])    // first policy allowing the Origin wins; 'global' = http.cors
  stream() {}

  @Get('/internal')
  @Cors(false)                        // no CORS headers at all
  internal() {}
}
```

The `*` + `credentials: true` rule is checked when the decorator runs.
`registerRoute(method, path, handler, { cors })` takes the same values.

### Security headers

```ts
createHttpApplication(AppModule, {
  security: true, // helmet-core defaults
  // or configure: { frameOptions: 'SAMEORIGIN', hsts: { maxAge: 31536000, includeSubDomains: true }, csp: "default-src 'self'" }
});
```

Defaults: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`. HSTS is **never** forced (safe for localhost) —
enable it explicitly. Handler-set headers are never overwritten.

### Rate limiting

```ts
import { Throttle, SkipThrottle, createThrottleGuard, registerHttpGuard } from '@nl-framework/http';

registerHttpGuard(createThrottleGuard()); // in-memory by default; pass { store } for Redis

@Throttle({ limit: 100, windowMs: 60_000 })
@Controller('/api')
class ApiController {
  @Get('/open') @SkipThrottle() open() {}
}
```

Fixed-window counting keyed by `throttle:{route}:{clientKey}`. The client key is
the connection's socket address; `X-Forwarded-For` is ignored because clients
can set it. Behind reverse proxies, pass `trustProxy: <number of proxies>` to
key on the address the nearest trusted proxy recorded, or supply your own
`keyResolver`. Over the limit → 429 with `Retry-After`.

### Static files + SSE

```ts
createHttpApplication(AppModule, {
  serveStatic: { prefix: '/assets', root: './public', maxAge: 3600 },
});
```

Served with `Bun.file` — ETag from size+mtime, 304 handling, and a path-traversal
guard. Return an `SseResponse` from any handler for Server-Sent Events with
headers, heartbeat, and client-disconnect cleanup handled for you:

```ts
import { SseResponse } from '@nl-framework/http';

@Get('/events')
events() {
  return new SseResponse((emit) => {
    const t = setInterval(() => emit({ event: 'tick', data: { at: Date.now() } }), 1000);
    return () => clearInterval(t);
  });
}
```

### Long-lived responses (idle timeout)

Bun closes a connection that has been idle for `idleTimeout` seconds (10 by
default), which cuts sparse streams and slow uploads. `@IdleTimeout(seconds)`
(class or method) makes the framework call `server.timeout(request, seconds)`
when the route is matched, before the body is read; `0` disables the timeout.

```ts
import { IdleTimeout } from '@nl-framework/http';

@Get('/jobs/:id/log')
@IdleTimeout(0)
log() { /* long poll / chunked stream */ }
```

Any response with `Content-Type: text/event-stream` (including every
`SseResponse`) gets `server.timeout(request, 0)` automatically, unless the route
set its own `@IdleTimeout`.

This needs the Bun server: `listen()` passes it. If you call `handle()` from
your own `fetch`, pass it along:
`fetch: (req, server) => app.handle(req, { server, clientAddress: server.requestIP(req)?.address })`.

### Raw bodies and body limits

By default the router reads and parses every body by `Content-Type` before the
handler runs. `@RawBody()` turns that off for the route and injects the
untouched body instead — for proxies, webhook signature checks, and uploads that
must be forwarded byte for byte.

```ts
import { BodyLimit, RawBody } from '@nl-framework/http';

@Put('/upload')
@BodyLimit(64 * 1024 * 1024)
upload(@RawBody() bytes: Uint8Array) {}               // buffered

@Put('/forward')
forward(@RawBody('stream') body: ReadableStream<Uint8Array> | null) {} // streamed
```

Both modes enforce the route's limit (`@BodyLimit`, else `http.bodyLimit`): a
`Content-Length` over it is refused with 413 before reading, and a chunked body
that goes over it fails with `PayloadTooLargeException` (413) as soon as the
limit is passed. `@Body()` is `undefined` on raw routes. `@Req()` also gives the
unread `Request`, but reading it directly bypasses the per-route limit (Bun's
`maxRequestBodySize` still applies).

`@BodyLimit(bytes)` works on parsed routes too, replacing both `bodyLimit` and
`multipartBodyLimit` for that route. `listen()` sets Bun's `maxRequestBodySize`
to the largest limit in use. For `registerRoute()`, pass
`{ rawBody: true, bodyLimit }` in the options.

### Wildcard routes

A trailing `/*name` segment matches the rest of the path, slashes included,
and exposes it as `params.name`. `@All()` routes every HTTP method to a handler.

```ts
@Controller('/registry')
class RegistryController {
  @All('/*path')
  proxy(@Param('path') path: string, @Req() request: Request) {}
}
// PUT /registry/maven/com/acme/lib/1.0/lib-1.0.jar -> path = 'maven/com/acme/lib/1.0/lib-1.0.jar'
```

- The wildcard must be the last segment and match at least one character
  (`/registry` and `/registry/` do not match `/registry/*path`). A bare `/*`
  exposes the remainder as `params['*']`.
- The value is decoded per segment; an encoded slash (`%2F`) stays encoded so
  segment boundaries survive. Use `new URL(request.url).pathname` for the exact
  bytes the client sent.
- Route selection is deterministic: the best API-version match wins; on a tie
  any static or `:param` route beats a catch-all; among catch-alls the longer
  literal prefix wins (`/registry/maven/*rest` beats `/registry/*path`);
  otherwise the first registered route wins.
- The value is untrusted input. URL parsing removes `.`/`..` segments, but a
  decoded value can still hold backslashes (`%5C`) or other characters that
  matter on a file system or in an upstream URL, so validate or normalise it
  before using it as a path.

### Route path syntax (changed in 0.7)

Literal characters in route paths are now matched literally (they are
regex-escaped), so `/v1.0` no longer also matches `/v1x0`, and regex syntax
such as `?`, `(` or `|` in a path no longer has special meaning. `*` is only
valid as a final `/*name` segment; anywhere else it throws when the route is
registered.

## License

Apache-2.0
