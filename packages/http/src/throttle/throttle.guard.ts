import { InMemoryCacheStore, type CacheStore } from '@nl-framework/core';
import type { CanActivate, GuardDecision, GuardFunction, HttpExecutionContext } from '../guards/types';
import { getClientAddress } from '../client-address';
import { resolveThrottleConfig, isThrottleSkipped, type ThrottleConfig } from './metadata';

export interface ThrottleGuardOptions {
  /** Backing store for request counts. Defaults to an in-memory store. */
  store?: CacheStore;
  /**
   * Derive the client identity from the request context. Defaults to the
   * connection's socket address (see `trustProxy` for apps behind a proxy).
   */
  keyResolver?: (context: HttpExecutionContext) => string;
  /**
   * Number of reverse proxies in front of the app that append to
   * `X-Forwarded-For`. With `0` (the default) the header is ignored, because
   * clients can set it to anything. With `n`, the client key is the address the
   * n-th proxy (counting from the app) saw, so values a client prepends are
   * skipped.
   */
  trustProxy?: number;
  /** Clock injection seam for testing window resets. Defaults to `Date.now`. */
  now?: () => number;
  /** Fallback config applied to routes without an explicit `@Throttle`. Off by default. */
  default?: ThrottleConfig;
}

/**
 * Client key from the socket address, or from `X-Forwarded-For` when the app
 * sits behind `trustProxy` proxies. Each proxy appends the address it received
 * the request from, so with the socket address appended the chain is
 * `[...client-supplied, proxy1-saw, ..., socket]`; the entry `trustProxy` places
 * from the end is the last one a trusted proxy wrote.
 */
export const createDefaultThrottleKeyResolver =
  (trustProxy = 0) =>
  (context: HttpExecutionContext): string => {
    const request = context.getRequest();
    const socket = getClientAddress(request);
    if (trustProxy > 0) {
      const forwarded = (request.headers.get('x-forwarded-for') ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const chain = socket ? [...forwarded, socket] : forwarded;
      const candidate = chain[Math.max(0, chain.length - 1 - trustProxy)];
      if (candidate) {
        return candidate;
      }
    }
    // Without a socket address (handle() called without one) every client
    // shares one bucket rather than trusting a spoofable header.
    return socket ?? 'unknown';
  };

/**
 * Fixed-window rate-limiting guard. Reads `@Throttle` config off the matched
 * route, counts requests per `throttle:{route}:{clientKey}:{window}` key in a
 * `CacheStore`, and returns a 429 with `Retry-After` once the limit is reached.
 */
export class ThrottleGuard implements CanActivate {
  private readonly store: CacheStore;
  private readonly keyResolver: (context: HttpExecutionContext) => string;
  private readonly now: () => number;
  private readonly fallback?: ThrottleConfig;
  /** Serializes the read-then-write per counter so concurrent requests can't overshoot. */
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(options: ThrottleGuardOptions = {}) {
    this.store = options.store ?? new InMemoryCacheStore();
    this.keyResolver = options.keyResolver ?? createDefaultThrottleKeyResolver(options.trustProxy);
    this.now = options.now ?? Date.now;
    this.fallback = options.default;
  }

  async canActivate(context: HttpExecutionContext): Promise<GuardDecision> {
    const controller = context.getClass();
    const handlerName = context.getHandlerName();

    if (controller && isThrottleSkipped(controller, handlerName)) {
      return true;
    }

    const config = (controller && resolveThrottleConfig(controller, handlerName)) ?? this.fallback;
    if (!config) {
      return true;
    }

    const clientKey = this.keyResolver(context);
    const routeKey = `${controller?.name ?? 'route'}.${String(handlerName ?? '')}`;
    const now = this.now();
    const windowStart = Math.floor(now / config.windowMs) * config.windowMs;
    const cacheKey = `throttle:${routeKey}:${clientKey}:${windowStart}`;

    const previous = this.pending.get(cacheKey) ?? Promise.resolve();
    const decision = previous.then(() => this.consume(cacheKey, config, windowStart, now));
    const settled = decision.catch(() => undefined);
    this.pending.set(cacheKey, settled);
    void settled.then(() => {
      if (this.pending.get(cacheKey) === settled) {
        this.pending.delete(cacheKey);
      }
    });
    return decision;
  }

  private async consume(
    cacheKey: string,
    config: ThrottleConfig,
    windowStart: number,
    now: number,
  ): Promise<GuardDecision> {
    const current = (await this.store.get<number>(cacheKey)) ?? 0;
    if (current >= config.limit) {
      const retryAfter = Math.max(1, Math.ceil((windowStart + config.windowMs - now) / 1000));
      return new Response(
        JSON.stringify({ statusCode: 429, message: 'Too Many Requests' }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(retryAfter),
          },
        },
      );
    }

    await this.store.set(cacheKey, current + 1, { ttl: config.windowMs });
    return true;
  }
}

/**
 * Build a configured throttle guard as a `GuardFunction`, ready to hand to
 * `registerHttpGuard` (global) or `@UseGuards`. A single guard instance (and its
 * store) is shared across all requests.
 *
 * ```ts
 * registerHttpGuard(createThrottleGuard({ default: { limit: 100, windowMs: 60_000 } }));
 * ```
 */
export const createThrottleGuard = (options: ThrottleGuardOptions = {}): GuardFunction => {
  const guard = new ThrottleGuard(options);
  return (context: HttpExecutionContext) => guard.canActivate(context);
};
