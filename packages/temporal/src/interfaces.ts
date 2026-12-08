import type { ClassType, Token } from '@nl-framework/core';
import type { Client, ClientOptions } from '@temporalio/client';
import type { ResolvedConnectionOptions, TemporalConnectionOptions } from './connection-options';

/**
 * Builds the SDK `Client`. The default dynamically imports `@temporalio/client`
 * and calls `Connection.connect` + `new Client`; tests (or apps with exotic
 * transports) can substitute their own.
 */
export type TemporalClientFactory = (
  resolved: ResolvedConnectionOptions,
  clientOptions: TemporalClientExtraOptions,
) => Promise<Client>;

/** `ClientOptions` that are not about the connection itself. */
export type TemporalClientExtraOptions = Omit<ClientOptions, 'connection' | 'namespace'>;

export interface TemporalLogger {
  log?(message: string, ...meta: unknown[]): void;
  info?(message: string, ...meta: unknown[]): void;
  warn?(message: string, ...meta: unknown[]): void;
  error?(message: string, ...meta: unknown[]): void;
}

export interface TemporalModuleOptions extends TemporalConnectionOptions {
  /**
   * Connect on first use (default `true`). A Temporal outage then degrades only
   * the features that use it instead of failing boot. `false` connects during
   * module init and fails boot when the server is unreachable.
   */
  lazy?: boolean;
  /** Extra SDK client options — `identity`, `dataConverter`, `interceptors`, `plugins`, … */
  clientOptions?: TemporalClientExtraOptions;
  /**
   * Owner tag for the injectable `ScheduleManager` (see
   * `ScheduleManagerOptions.owner`). Required to prune undeclared schedules.
   */
  scheduleOwner?: string;
  /** Replace how the SDK client is built (testing, custom transports). */
  clientFactory?: TemporalClientFactory;
  /** Logger for connect/reconnect messages. Silent by default. */
  logger?: TemporalLogger;
}

export interface TemporalModuleAsyncOptions {
  imports?: ClassType[];
  inject?: Token[];
  useFactory: (...args: any[]) => TemporalModuleOptions | Promise<TemporalModuleOptions>;
}
