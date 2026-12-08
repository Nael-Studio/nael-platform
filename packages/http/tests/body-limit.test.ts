import { afterEach, describe, expect, it } from 'bun:test';
import { Controller, Module } from '@nl-framework/core';
import {
  Body,
  clearHttpGuards,
  clearHttpRouteRegistrars,
  createHttpApplication,
  Post,
  registerHttpGuard,
  UploadedFile,
  UploadedFileHandle,
  type HttpApplication,
} from '../src/index';

const ORIGIN = 'http://limits.local';

@Controller('/limits')
class LimitsController {
  @Post('/json')
  json(@Body() body: unknown) {
    return { body };
  }

  @Post('/text')
  text(@Body() body: string) {
    return { length: body.length };
  }

  @Post('/form')
  form(@Body() body: Record<string, string>) {
    return body;
  }

  @Post('/upload')
  upload(@UploadedFile('file') file: UploadedFileHandle) {
    return { size: file.size };
  }
}

@Module({ controllers: [LimitsController] })
class LimitsModule {}

let app: HttpApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  clearHttpGuards();
  clearHttpRouteRegistrars();
});

const post = (path: string, body: BodyInit, contentType?: string) =>
  app!.handle(
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: contentType ? { 'content-type': contentType } : undefined,
      body,
    }),
  );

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
      controller.enqueue(new Uint8Array(size).fill(97));
    },
  });
};

describe('request body limits', () => {
  it('parses bodies within the limit as before', async () => {
    app = await createHttpApplication(LimitsModule, { bodyLimit: 1024 });

    expect(await (await post('/limits/json', '{"a":1}', 'application/json')).json()).toEqual({
      body: { a: 1 },
    });
    expect(await (await post('/limits/text', 'hello', 'text/plain')).json()).toEqual({ length: 5 });
    expect(await (await post('/limits/form', 'a=1&b=two', 'application/x-www-form-urlencoded')).json()).toEqual({
      a: '1',
      b: 'two',
    });
  });

  it('rejects a JSON body over the limit with 413', async () => {
    app = await createHttpApplication(LimitsModule, { bodyLimit: 16 });
    const response = await post('/limits/json', JSON.stringify({ data: 'x'.repeat(64) }), 'application/json');
    expect(response.status).toBe(413);
  });

  it('rejects a chunked body that grows past the limit', async () => {
    app = await createHttpApplication(LimitsModule, { bodyLimit: 1024 });
    const response = await post('/limits/text', chunked(10, 512), 'text/plain');
    expect(response.status).toBe(413);
  });

  it('applies the multipart limit to uploads', async () => {
    app = await createHttpApplication(LimitsModule, { multipartBodyLimit: 2048 });

    const small = new FormData();
    small.append('file', new File([new Uint8Array(100)], 'a.bin'));
    expect(await (await post('/limits/upload', small)).json()).toEqual({ size: 100 });

    const large = new FormData();
    large.append('file', new File([new Uint8Array(10_000)], 'b.bin'));
    expect((await post('/limits/upload', large)).status).toBe(413);
  });

  it('returns 400 for malformed JSON', async () => {
    app = await createHttpApplication(LimitsModule, {});
    expect((await post('/limits/json', '{nope', 'application/json')).status).toBe(400);
  });

  it('rejects an oversized body before guards run', async () => {
    let guardCalls = 0;
    registerHttpGuard(() => {
      guardCalls += 1;
      return true;
    });
    app = await createHttpApplication(LimitsModule, { bodyLimit: 16 });
    const response = await post('/limits/json', JSON.stringify({ data: 'x'.repeat(64) }), 'application/json');
    expect(response.status).toBe(413);
    expect(guardCalls).toBe(0);
  });
});
