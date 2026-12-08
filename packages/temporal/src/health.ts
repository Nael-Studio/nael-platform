import type { Token } from '@nl-framework/core';
import { TemporalClient, type TemporalHealthResult } from './temporal-client';

export interface TemporalIndicatorOptions {
  /** Use this client instead of resolving one from DI. */
  client?: TemporalClient;
  /** DI token to resolve the client from. Default `TemporalClient`. */
  token?: Token<TemporalClient>;
  /** Indicator name. Default `temporal`. */
  name?: string;
}

interface ResolveContext {
  resolve<T>(token: Token<T>): Promise<T | undefined>;
}

/**
 * Readiness indicator for `@nl-framework/health` (structurally compatible —
 * no import of that package is needed). Pings the frontend with
 * `GetSystemInfo`; a failed ping also makes the shared client reconnect.
 *
 * @example
 * ```ts
 * HealthModule.forRoot({ indicators: [temporalIndicator()] })
 * ```
 */
export const temporalIndicator = (options: TemporalIndicatorOptions = {}) => {
  let client = options.client;
  let context: ResolveContext | undefined;
  const token = options.token ?? TemporalClient;

  return {
    name: options.name ?? 'temporal',

    async bind(ctx: ResolveContext): Promise<void> {
      context = ctx;
      client ??= await ctx.resolve(token);
    },

    async check(): Promise<TemporalHealthResult> {
      if (!client && context) client = await context.resolve(token);
      if (!client) {
        return { status: 'down', details: { reason: 'not configured' } };
      }
      return client.checkHealth();
    },
  };
};
