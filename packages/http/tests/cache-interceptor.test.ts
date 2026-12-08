import { describe, expect, it } from 'bun:test';
import { InMemoryCacheStore } from '@nl-framework/core';
import { HttpCacheInterceptor, type HttpExecutionContext } from '../src/index';

const contextFor = (headers: Record<string, string> = {}, url = 'http://cache.local/me') =>
  ({ getRequest: () => new Request(url, { headers }) }) as unknown as HttpExecutionContext;

/** Calls the interceptor with a handler that answers with `respond()` and counts calls. */
const run = async (
  interceptor: HttpCacheInterceptor,
  context: HttpExecutionContext,
  respond: () => unknown,
) => {
  let calls = 0;
  const result = await interceptor.intercept(context, {
    handle: async () => {
      calls += 1;
      return respond();
    },
  });
  return { result, calls };
};

describe('HttpCacheInterceptor', () => {
  it('caches anonymous GET responses by URL', async () => {
    const interceptor = new HttpCacheInterceptor({ store: new InMemoryCacheStore() });
    await run(interceptor, contextFor(), () => ({ n: 1 }));
    const second = await run(interceptor, contextFor(), () => ({ n: 2 }));
    expect(second).toEqual({ result: { n: 1 }, calls: 0 });
  });

  it('never serves one user the response cached for another', async () => {
    const interceptor = new HttpCacheInterceptor({ store: new InMemoryCacheStore() });
    await run(interceptor, contextFor({ cookie: 'session=alice' }), () => ({ user: 'alice' }));

    const bob = await run(interceptor, contextFor({ cookie: 'session=bob' }), () => ({ user: 'bob' }));
    expect(bob.result).toEqual({ user: 'bob' });

    const bearer = await run(interceptor, contextFor({ authorization: 'Bearer t' }), () => ({ user: 'tok' }));
    expect(bearer.result).toEqual({ user: 'tok' });

    // The same user still gets a cache hit.
    const aliceAgain = await run(interceptor, contextFor({ cookie: 'session=alice' }), () => ({ user: 'x' }));
    expect(aliceAgain).toEqual({ result: { user: 'alice' }, calls: 0 });
  });

  it('does not cache responses that set cookies', async () => {
    const interceptor = new HttpCacheInterceptor({ store: new InMemoryCacheStore() });
    const withCookie = () =>
      new Response('first', { headers: { 'set-cookie': 'session=alice; HttpOnly' } });
    await run(interceptor, contextFor(), withCookie);

    const second = await run(interceptor, contextFor(), () => new Response('second'));
    expect(second.calls).toBe(1);
    expect(await (second.result as Response).text()).toBe('second');
  });

  it('does not cache responses marked private or no-store', async () => {
    for (const directive of ['private', 'no-store', 'max-age=60, private']) {
      const interceptor = new HttpCacheInterceptor({ store: new InMemoryCacheStore() });
      await run(interceptor, contextFor(), () => new Response('a', { headers: { 'cache-control': directive } }));
      const second = await run(interceptor, contextFor(), () => new Response('b'));
      expect(second.calls).toBe(1);
    }
  });

  it('caches public Response objects without replaying Set-Cookie', async () => {
    const interceptor = new HttpCacheInterceptor({
      store: new InMemoryCacheStore(),
      // A custom predicate that would allow cookie-setting responses through.
      shouldCacheResult: () => true,
    });
    await run(interceptor, contextFor(), () =>
      new Response('body', { headers: { 'set-cookie': 'session=alice', 'x-kept': '1' } }),
    );
    const second = await run(interceptor, contextFor(), () => new Response('fresh'));
    const response = second.result as Response;
    expect(second.calls).toBe(0);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-kept')).toBe('1');
  });
});
