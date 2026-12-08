/**
 * A routing stand-in for global `fetch`, for testing services that call out over HTTP.
 *
 * Routes are matched in declaration order on method and URL (substring, RegExp or
 * predicate). Anything unmatched throws rather than returning a default 200: a
 * service quietly succeeding against a call the test never described is exactly
 * the false green worth avoiding. Every call is recorded (JSON bodies parsed) so a
 * test can assert on what was sent.
 */

export interface FakeFetchRequest {
  /** Upper-cased HTTP method. */
  method: string;
  url: string;
  /**
   * Request headers. Plain-object / tuple headers keep the caller's key casing;
   * `Headers` instances are lower-cased. Use {@link FakeFetchRequest.header} for a
   * case-insensitive lookup.
   */
  headers: Record<string, string>;
  /** Case-insensitive header lookup. */
  header(name: string): string | undefined;
  /** Parsed when the body was JSON, otherwise the raw string; `undefined` without a body. */
  body: unknown;
  /** The body as text (`undefined` without a body). */
  rawBody: string | undefined;
}

export interface FakeFetchResponse {
  status?: number;
  statusText?: string;
  /** Serialised as a JSON body (`content-type: application/json`). */
  json?: unknown;
  /** Sent verbatim; takes precedence over `json`. */
  text?: string;
  headers?: Record<string, string>;
}

export type FakeFetchReply = FakeFetchResponse | Response;

/** A URL substring, a RegExp tested against the full URL, or a predicate. */
export type FakeFetchUrlMatcher = string | RegExp | ((url: string) => boolean);

export interface FakeFetchRoute {
  /** Which URLs this route serves; any URL when omitted. */
  url?: FakeFetchUrlMatcher;
  /** Restrict to one or more HTTP verbs (case-insensitive); any verb when omitted. */
  method?: string | string[];
  /** Extra predicate over the whole request (headers, body, ...). */
  match?: (request: FakeFetchRequest) => boolean;
  /**
   * A fixed response, or one computed from the request. A `Response` instance is
   * cloned per call. Defaults to `200` with a `{}` JSON body.
   */
  respond?: FakeFetchReply | ((request: FakeFetchRequest) => FakeFetchReply | Promise<FakeFetchReply>);
  /** Reject with this instead of responding — an unreachable host, a reset connection. */
  throws?: unknown;
  /** Serve this route at most once, then fall through to later routes. */
  once?: boolean;
  /** Serve this route at most `times` times (generalises `once`). */
  times?: number;
}

export interface FakeFetch {
  /** The stand-in; assign to `globalThis.fetch` or inject it. */
  fetch: typeof fetch;
  /** Every request made, in order (including ones that matched no route). */
  calls: FakeFetchRequest[];
  /** Recorded requests whose URL matches `url` (and `method`, when given). */
  matching(url: FakeFetchUrlMatcher, method?: string): FakeFetchRequest[];
  /** The most recent request, if any. */
  lastCall(): FakeFetchRequest | undefined;
  /** Adds a route after the existing ones. */
  route(route: FakeFetchRoute): this;
  /** Adds a route ahead of the existing ones. */
  prepend(route: FakeFetchRoute): this;
  /** Routes that have not served a single request — handy for "every stub was hit" assertions. */
  unusedRoutes(): FakeFetchRoute[];
  /** Forgets recorded calls (routes and their usage counts are kept). */
  clearCalls(): void;
}

export interface InstalledFakeFetch extends FakeFetch {
  /** Restores the `fetch` that was in place before the first active fake was installed. */
  restore(): void;
}

interface RouteState {
  route: FakeFetchRoute;
  served: number;
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const parseBody = (raw: string | undefined): unknown => {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

const readHeaders = (raw: HeadersInit | undefined): Record<string, string> => {
  if (!raw) return {};
  if (raw instanceof Headers) return Object.fromEntries(raw.entries());
  if (Array.isArray(raw)) return Object.fromEntries(raw);
  return { ...(raw as Record<string, string>) };
};

const readBody = async (body: BodyInit | null | undefined): Promise<string | undefined> => {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  return new Response(body).text();
};

const describeMatcher = (matcher: FakeFetchUrlMatcher | undefined): string => {
  if (matcher === undefined) return '*';
  if (typeof matcher === 'function') return '<predicate>';
  return String(matcher);
};

const urlMatches = (matcher: FakeFetchUrlMatcher | undefined, url: string): boolean => {
  if (matcher === undefined) return true;
  if (typeof matcher === 'string') return url.includes(matcher);
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    return matcher.test(url);
  }
  return matcher(url);
};

const methodMatches = (method: string | string[] | undefined, actual: string): boolean => {
  if (!method) return true;
  const methods = Array.isArray(method) ? method : [method];
  return methods.some((candidate) => candidate.toUpperCase() === actual);
};

const routeLimit = (route: FakeFetchRoute): number =>
  route.times ?? (route.once ? 1 : Number.POSITIVE_INFINITY);

const recordRequest = async (input: RequestInfo | URL, init?: RequestInit): Promise<FakeFetchRequest> => {
  let method: string;
  let url: string;
  let headers: Record<string, string>;
  let rawBody: string | undefined;

  if (input instanceof Request) {
    url = input.url;
    method = init?.method ?? input.method;
    headers = { ...readHeaders(input.headers), ...readHeaders(init?.headers) };
    rawBody = init?.body !== undefined ? await readBody(init.body) : input.body ? await input.clone().text() : undefined;
  } else {
    url = String(input);
    method = init?.method ?? 'GET';
    headers = readHeaders(init?.headers);
    rawBody = await readBody(init?.body);
  }

  return {
    method: method.toUpperCase(),
    url,
    headers,
    header: (name: string) => {
      const lower = name.toLowerCase();
      const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === lower);
      return key === undefined ? undefined : headers[key];
    },
    body: parseBody(rawBody),
    rawBody,
  };
};

const toResponse = (reply: FakeFetchReply): Response => {
  if (reply instanceof Response) {
    return reply.clone();
  }
  const status = reply.status ?? 200;
  const headers: Record<string, string> = {};
  let body: string | null;
  if (NULL_BODY_STATUSES.has(status)) {
    body = null;
  } else if (reply.text !== undefined) {
    body = reply.text;
    headers['content-type'] = 'text/plain;charset=utf-8';
  } else {
    body = JSON.stringify(reply.json ?? {});
    headers['content-type'] = 'application/json';
  }
  return new Response(body, {
    status,
    statusText: reply.statusText ?? '',
    headers: { ...headers, ...(reply.headers ?? {}) },
  });
};

/**
 * Build a routing `fetch` stand-in. Does not touch `globalThis.fetch`; see
 * {@link installFakeFetch} / {@link withFakeFetch} for that.
 *
 * @example
 * const fake = createFakeFetch([
 *   { method: 'POST', url: '/tokens', respond: { json: { token: 't' } } },
 *   { url: /\/users\/\d+$/, respond: (req) => ({ json: { id: req.url.split('/').pop() } }) },
 *   { url: '/flaky', throws: new TypeError('fetch failed'), once: true },
 * ]);
 * const client = new ApiClient({ fetch: fake.fetch });
 */
export const createFakeFetch = (routes: FakeFetchRoute[] = []): FakeFetch => {
  const calls: FakeFetchRequest[] = [];
  const states: RouteState[] = routes.map((route) => ({ route, served: 0 }));

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = await recordRequest(input, init);
    calls.push(request);

    const state = states.find(
      ({ route, served }) =>
        served < routeLimit(route) &&
        methodMatches(route.method, request.method) &&
        urlMatches(route.url, request.url) &&
        (!route.match || route.match(request)),
    );

    if (!state) {
      const known = states
        .map(({ route }) => {
          const method = route.method ? [route.method].flat().join('|').toUpperCase() : '*';
          return `${method} ${describeMatcher(route.url)}${route.match ? ' (+match)' : ''}`;
        })
        .join(', ');
      throw new Error(`fakeFetch: no route for ${request.method} ${request.url}. Known routes: ${known || '(none)'}`);
    }

    state.served += 1;
    if (state.route.throws !== undefined) {
      throw state.route.throws;
    }
    const respond = state.route.respond ?? {};
    const reply = typeof respond === 'function' ? await respond(request) : respond;
    return toResponse(reply);
  }) as typeof fetch;

  const fake: FakeFetch = {
    fetch: fetchImpl,
    calls,
    matching: (url, method) =>
      calls.filter((call) => urlMatches(url, call.url) && methodMatches(method, call.method)),
    lastCall: () => calls[calls.length - 1],
    route(route) {
      states.push({ route, served: 0 });
      return this;
    },
    prepend(route) {
      states.unshift({ route, served: 0 });
      return this;
    },
    unusedRoutes: () => states.filter((state) => state.served === 0).map((state) => state.route),
    clearCalls: () => {
      calls.length = 0;
    },
  };
  return fake;
};

const installedFakes = new WeakSet<typeof fetch>();
let fetchBeforeFakes: typeof fetch | undefined;

/**
 * Install a fake as `globalThis.fetch`. `restore()` (or {@link restoreFetch})
 * reinstates the `fetch` that was in place before the *first* still-active fake,
 * so installing twice in one test never leaves a fake behind for later test files
 * (Bun shares one global across files).
 *
 * @example
 * let fake: InstalledFakeFetch;
 * beforeEach(() => { fake = installFakeFetch([{ url: '/health', respond: { json: { ok: true } } }]); });
 * afterEach(() => restoreFetch());
 */
export const installFakeFetch = (routes: FakeFetchRoute[] = []): InstalledFakeFetch => {
  const fake = createFakeFetch(routes);
  if (!installedFakes.has(globalThis.fetch)) {
    fetchBeforeFakes = globalThis.fetch;
  }
  installedFakes.add(fake.fetch);
  globalThis.fetch = fake.fetch;
  return Object.assign(fake, { restore: restoreFetch });
};

/** Restore the real `fetch` if a fake installed by {@link installFakeFetch} is active. No-op otherwise. */
export const restoreFetch = (): void => {
  if (fetchBeforeFakes && installedFakes.has(globalThis.fetch)) {
    globalThis.fetch = fetchBeforeFakes;
  }
  fetchBeforeFakes = undefined;
};

/**
 * Run `body` with a fake `fetch` installed, restoring it afterwards even if `body`
 * throws. Returns `body`'s result.
 *
 * @example
 * await withFakeFetch([{ url: '/ping', respond: { text: 'pong' } }], async (fake) => {
 *   await service.ping();
 *   expect(fake.calls).toHaveLength(1);
 * });
 */
export const withFakeFetch = async <T>(
  routes: FakeFetchRoute[],
  body: (fake: FakeFetch) => T | Promise<T>,
): Promise<T> => {
  const fake = installFakeFetch(routes);
  try {
    return await body(fake);
  } finally {
    fake.restore();
  }
};

/**
 * Run `body` with `setTimeout` firing on the next microtask, so retry / polling
 * loops with fixed delays finish instantly. The original is restored afterwards.
 */
export const withInstantTimers = async <T>(body: () => Promise<T>): Promise<T> => {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, _timeout?: number, ...args: unknown[]) => {
    if (typeof handler === 'function') queueMicrotask(() => (handler as (...a: unknown[]) => void)(...args));
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  try {
    return await body();
  } finally {
    globalThis.setTimeout = original;
  }
};
