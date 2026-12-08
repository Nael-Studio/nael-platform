import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  All,
  Body,
  BodyLimit,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Get,
  Param,
  Post,
  Put,
  RawBody,
  registerHttpRouteRegistrar,
  Req,
  type HttpApplication,
  type RequestContext,
} from '../src/index';
import { createRouteMatcher, extractParams } from '../src/router/path-utils';

const ORIGIN = 'http://raw.local';

@Controller('/raw')
class RawController {
  @Post('/bytes')
  bytes(@RawBody() body: Uint8Array, @Body() parsed: unknown) {
    return { length: body.byteLength, first: body[0], parsed: parsed ?? null };
  }

  @Post('/stream')
  async stream(@RawBody('stream') body: ReadableStream<Uint8Array> | null) {
    if (!body) {
      return { length: 0 };
    }
    let length = 0;
    for await (const chunk of body) {
      length += chunk.byteLength;
    }
    return { length };
  }

  @Put('/big')
  @BodyLimit(64)
  big(@RawBody() body: Uint8Array) {
    return { length: body.byteLength };
  }

  @Post('/parsed-big')
  @BodyLimit(64)
  parsedBig(@Body() body: string) {
    return { length: body.length };
  }
}

@Controller('/registry')
class RegistryController {
  @Get('/npm/-/ping')
  ping() {
    return 'static';
  }

  @Get('/npm/:name')
  npm(@Param('name') name: string) {
    return `param:${name}`;
  }

  @All('/*path')
  proxy(@Param('path') path: string, @Req() request: Request) {
    return { method: request.method, path };
  }

  @Get('/maven/*rest')
  maven(@Param('rest') rest: string) {
    return `maven:${rest}`;
  }
}

@Module({ controllers: [RawController, RegistryController] })
class RawModule {}

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpRouteRegistrars();
});

const send = (method: string, path: string, body?: BodyInit, headers?: Record<string, string>) =>
  app!.handle(new Request(`${ORIGIN}${path}`, { method, body, headers }));

/** A body with no Content-Length, delivered in chunks. */
const chunked = (chunks: number, size: number): ReadableStream<Uint8Array> => {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(size).fill(7));
    },
  });
};

describe('@RawBody', () => {
  it('hands over the exact bytes and skips parsing', async () => {
    app = await createHttpApplication(RawModule, { bodyLimit: 32 });
    const res = await send('POST', '/raw/bytes', '{"a":1}', { 'content-type': 'application/json' });
    expect(await res.json()).toEqual({ length: 7, first: '{'.charCodeAt(0), parsed: null });
  });

  it('does not reject malformed JSON on raw routes', async () => {
    app = await createHttpApplication(RawModule);
    const res = await send('POST', '/raw/bytes', '{not json', { 'content-type': 'application/json' });
    expect(res.status).toBe(200);
  });

  it('enforces the global limit on raw bytes', async () => {
    app = await createHttpApplication(RawModule, { bodyLimit: 16 });
    expect((await send('POST', '/raw/bytes', new Uint8Array(17))).status).toBe(413);
    expect((await send('POST', '/raw/bytes', chunked(3, 10))).status).toBe(413);
    expect((await send('POST', '/raw/bytes', new Uint8Array(16))).status).toBe(200);
  });

  it('streams the body and enforces the limit while streaming', async () => {
    app = await createHttpApplication(RawModule, { bodyLimit: 16 });
    expect(await (await send('POST', '/raw/stream', chunked(2, 8))).json()).toEqual({ length: 16 });
    // Declared length over the limit: refused before reading.
    expect((await send('POST', '/raw/stream', new Uint8Array(17))).status).toBe(413);
    // Chunked over the limit: the stream errors with 413 mid-read.
    expect((await send('POST', '/raw/stream', chunked(3, 10))).status).toBe(413);
    expect(await (await send('POST', '/raw/stream')).json()).toEqual({ length: 0 });
  });

  it('applies @BodyLimit to raw and parsed routes', async () => {
    app = await createHttpApplication(RawModule, { bodyLimit: 16 });
    expect(await (await send('PUT', '/raw/big', new Uint8Array(64))).json()).toEqual({ length: 64 });
    expect((await send('PUT', '/raw/big', new Uint8Array(65))).status).toBe(413);
    const text = 'x'.repeat(40);
    expect(await (await send('POST', '/raw/parsed-big', text, { 'content-type': 'text/plain' })).json()).toEqual({
      length: 40,
    });
  });

  it('supports rawBody/bodyLimit on registrar routes', async () => {
    registerHttpRouteRegistrar(({ registerRoute }) => {
      registerRoute(
        'POST',
        '/hook',
        async (ctx: RequestContext) => ({ body: ctx.body ?? null, text: await ctx.request.text() }),
        { rawBody: true, bodyLimit: 8 },
      );
    });
    app = await createHttpApplication(RawModule);
    const res = await send('POST', '/hook', '{"a":1}', { 'content-type': 'application/json' });
    expect(await res.json()).toEqual({ body: null, text: '{"a":1}' });
  });

  it('raises Bun maxRequestBodySize to the largest route limit', async () => {
    app = await createHttpApplication(RawModule, { bodyLimit: 16, multipartBodyLimit: 16 });
    const server = await app.listen(0);
    const res = await fetch(`http://localhost:${server.port}/raw/big`, {
      method: 'PUT',
      body: new Uint8Array(60),
    });
    expect(await res.json()).toEqual({ length: 60 });
  });
});

describe('wildcard routes', () => {
  it('captures the remainder including slashes', async () => {
    app = await createHttpApplication(RawModule);
    const res = await send('PUT', '/registry/pypi/upload/a/b/c.whl', 'x');
    expect(await res.json()).toEqual({ method: 'PUT', path: 'pypi/upload/a/b/c.whl' });
  });

  it('prefers static and param routes over a catch-all', async () => {
    app = await createHttpApplication(RawModule);
    expect(await (await send('GET', '/registry/npm/-/ping')).text()).toBe('static');
    expect(await (await send('GET', '/registry/npm/left-pad')).text()).toBe('param:left-pad');
    // Deeper than the param route: falls to a catch-all.
    expect(await (await send('GET', '/registry/npm/left-pad/1.0.0')).json()).toEqual({
      method: 'GET',
      path: 'npm/left-pad/1.0.0',
    });
  });

  it('prefers the catch-all with the longer literal prefix', async () => {
    app = await createHttpApplication(RawModule);
    // `/registry/maven/*rest` is registered after `/registry/*path` but is more specific.
    expect(await (await send('GET', '/registry/maven/com/acme/lib/1.0/lib-1.0.jar')).text()).toBe(
      'maven:com/acme/lib/1.0/lib-1.0.jar',
    );
  });

  it('requires at least one character after the prefix', async () => {
    app = await createHttpApplication(RawModule);
    expect((await send('GET', '/registry')).status).toBe(404);
    expect((await send('GET', '/registry/')).status).toBe(404);
  });

  it('decodes segments but keeps encoded slashes encoded', () => {
    const matcher = createRouteMatcher('/files/*path');
    expect(extractParams(matcher, '/files/%40scope%2Fname/a%20b')).toEqual({ path: '@scope%2Fname/a b' });
    expect(createRouteMatcher('/x/*').paramNames).toEqual(['*']);
  });

  it('rejects a wildcard that is not the final segment', () => {
    expect(() => createRouteMatcher('/a/*rest/b')).toThrow();
  });

  it('treats literal regex characters in paths literally', () => {
    const matcher = createRouteMatcher('/v1.0/:id');
    expect(extractParams(matcher, '/v1.0/7')).toEqual({ id: '7' });
    expect(extractParams(matcher, '/v1x0/7')).toBeNull();
  });
});
