import { afterEach, describe, expect, it } from 'bun:test';
import {
  createFakeFetch,
  installFakeFetch,
  restoreFetch,
  withFakeFetch,
  withInstantTimers,
} from '../src/fake-fetch';

const realFetch = globalThis.fetch;

afterEach(() => {
  restoreFetch();
});

describe('createFakeFetch', () => {
  it('routes by method and URL substring in declaration order', async () => {
    const fake = createFakeFetch([
      { method: 'POST', url: '/users', respond: { status: 201, json: { created: true } } },
      { url: '/users', respond: { json: [{ id: 1 }] } },
    ]);

    const list = await fake.fetch('https://api.test/users');
    expect(list.status).toBe(200);
    expect(list.headers.get('content-type')).toBe('application/json');
    expect(await list.json()).toEqual([{ id: 1 }]);

    const created = await fake.fetch('https://api.test/users', { method: 'post', body: '{}' });
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ created: true });
  });

  it('matches RegExp, URL predicates, method lists and request predicates', async () => {
    const fake = createFakeFetch([
      { url: /\/items\/\d+$/, method: ['PUT', 'PATCH'], respond: { text: 'updated' } },
      {
        url: (url) => url.endsWith('/admin'),
        match: (req) => req.header('x-role') === 'admin',
        respond: { text: 'hi' },
      },
    ]);

    expect(await (await fake.fetch('https://x/items/42', { method: 'PATCH' })).text()).toBe('updated');
    expect(await (await fake.fetch('https://x/admin', { headers: { 'X-Role': 'admin' } })).text()).toBe('hi');
    await expect(fake.fetch('https://x/items/abc', { method: 'PUT' })).rejects.toThrow(
      'fakeFetch: no route for PUT https://x/items/abc',
    );
    await expect(fake.fetch('https://x/admin')).rejects.toThrow('no route');
  });

  it('throws on unmatched calls, listing known routes, and still records them', async () => {
    const fake = createFakeFetch([{ method: 'GET', url: '/known' }]);
    await expect(fake.fetch('https://x/unknown', { method: 'DELETE' })).rejects.toThrow(
      'fakeFetch: no route for DELETE https://x/unknown. Known routes: GET /known',
    );
    expect(fake.calls).toHaveLength(1);
  });

  it('records calls with parsed JSON bodies, raw text bodies and headers', async () => {
    const fake = createFakeFetch([{ url: '/' }]);
    await fake.fetch('https://x/a', {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'n' }),
    });
    await fake.fetch('https://x/b', { method: 'POST', body: 'plain text' });
    await fake.fetch('https://x/c', { method: 'POST', body: new URLSearchParams({ q: '1' }) });
    await fake.fetch(new Request('https://x/d', { method: 'PUT', headers: { 'X-A': '1' }, body: '[1,2]' }));

    const [a, b, c, d] = fake.calls;
    expect(a!.method).toBe('POST');
    expect(a!.body).toEqual({ name: 'n' });
    expect(a!.headers.Authorization).toBe('Bearer t');
    expect(a!.header('authorization')).toBe('Bearer t');
    expect(b!.body).toBe('plain text');
    expect(c!.rawBody).toBe('q=1');
    expect(d!.method).toBe('PUT');
    expect(d!.body).toEqual([1, 2]);
    expect(d!.header('x-a')).toBe('1');
    expect(fake.calls.map((call) => call.url)).toEqual(['https://x/a', 'https://x/b', 'https://x/c', 'https://x/d']);
    expect(fake.lastCall()?.url).toBe('https://x/d');
    expect(fake.matching('/a')).toHaveLength(1);
    expect(fake.matching(/x\/[bc]$/, 'POST')).toHaveLength(2);
    expect(fake.matching('/', 'GET')).toHaveLength(0);
  });

  it('supports dynamic (async) responders, Response instances, throws, once and times', async () => {
    let n = 0;
    const fake = createFakeFetch([
      { url: '/flaky', throws: new TypeError('fetch failed'), once: true },
      { url: '/flaky', respond: { json: { ok: true } } },
      { url: '/poll', respond: { json: { status: 'queued' } }, times: 2 },
      { url: '/poll', respond: { json: { status: 'done' } } },
      { url: '/count', respond: async () => ({ json: { n: ++n } }) },
      { url: '/raw', respond: new Response('raw-body', { status: 418 }) },
      { url: '/empty', respond: { status: 204 } },
    ]);

    await expect(fake.fetch('https://x/flaky')).rejects.toThrow('fetch failed');
    expect(await (await fake.fetch('https://x/flaky')).json()).toEqual({ ok: true });

    const statuses: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const body = (await (await fake.fetch('https://x/poll')).json()) as { status: string };
      statuses.push(body.status);
    }
    expect(statuses).toEqual(['queued', 'queued', 'done']);

    expect(await (await fake.fetch('https://x/count')).json()).toEqual({ n: 1 });
    expect(await (await fake.fetch('https://x/count')).json()).toEqual({ n: 2 });

    // A static Response can be served repeatedly.
    for (let i = 0; i < 2; i += 1) {
      const raw = await fake.fetch('https://x/raw');
      expect(raw.status).toBe(418);
      expect(await raw.text()).toBe('raw-body');
    }

    const empty = await fake.fetch('https://x/empty');
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe('');
  });

  it('defaults to 200 with an empty JSON object; supports route/prepend/unusedRoutes/clearCalls', async () => {
    const fake = createFakeFetch([{ url: '/a' }, { url: '/never' }]);
    expect(await (await fake.fetch('https://x/a')).json()).toEqual({});

    fake.prepend({ url: '/a', respond: { json: 'first' } }).route({ url: '/b', respond: { text: 'b' } });
    expect(await (await fake.fetch('https://x/a')).json()).toBe('first');
    expect(await (await fake.fetch('https://x/b')).text()).toBe('b');
    expect(fake.unusedRoutes().map((route) => route.url)).toEqual(['/never']);

    fake.clearCalls();
    expect(fake.calls).toEqual([]);
  });
});

describe('installing the fake', () => {
  it('installFakeFetch replaces globalThis.fetch and restore() reinstates the original', async () => {
    const fake = installFakeFetch([{ url: '/ping', respond: { text: 'pong' } }]);
    expect(globalThis.fetch).toBe(fake.fetch);
    expect(await (await fetch('https://x/ping')).text()).toBe('pong');
    fake.restore();
    expect(globalThis.fetch).toBe(realFetch);
  });

  it('restores the real fetch even after installing twice', () => {
    installFakeFetch([]);
    const second = installFakeFetch([]);
    expect(globalThis.fetch).toBe(second.fetch);
    second.restore();
    expect(globalThis.fetch).toBe(realFetch);
  });

  it('restoreFetch is a no-op when no fake is installed', () => {
    restoreFetch();
    expect(globalThis.fetch).toBe(realFetch);
  });

  it('withFakeFetch scopes the fake to the callback, even when it throws', async () => {
    const result = await withFakeFetch([{ url: '/v', respond: { json: 7 } }], async (fake) => {
      const value = await (await fetch('https://x/v')).json();
      expect(fake.calls).toHaveLength(1);
      return value;
    });
    expect(result).toBe(7);
    expect(globalThis.fetch).toBe(realFetch);

    await expect(
      withFakeFetch([], async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(globalThis.fetch).toBe(realFetch);
  });
});

describe('withInstantTimers', () => {
  it('fires setTimeout callbacks immediately and restores the real timer', async () => {
    const original = globalThis.setTimeout;
    const started = Date.now();
    const value = await withInstantTimers(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      return await new Promise<string>((resolve) => setTimeout((arg: string) => resolve(arg), 10_000, 'arg'));
    });
    expect(value).toBe('arg');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(globalThis.setTimeout).toBe(original);
  });
});
