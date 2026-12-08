import type { OnModuleDestroy, OnModuleInit } from '@nl-framework/core';
import type {
  Client,
  Workflow,
  WorkflowHandle,
  WorkflowResultType,
  WorkflowSignalWithStartOptions,
  WorkflowStartOptions,
} from '@temporalio/client';
import {
  resolveConnectionOptions,
  type ResolvedConnectionOptions,
  type TemporalConnectionOptions,
} from './connection-options';
import { isConnectionError, isWorkflowAlreadyStartedError } from './errors';
import type {
  TemporalClientExtraOptions,
  TemporalClientFactory,
  TemporalLogger,
  TemporalModuleOptions,
} from './interfaces';

/** Default factory: lazily imports the SDK so `@nl-framework/temporal` loads without it. */
export const defaultTemporalClientFactory: TemporalClientFactory = async (resolved, clientOptions) => {
  const { Connection, Client } = await import('@temporalio/client');
  const connection = await Connection.connect(resolved.connection);
  return new Client({ ...clientOptions, connection, namespace: resolved.namespace });
};

export interface StartIdempotentResult<T extends Workflow = Workflow> {
  /** `false` when a run with this workflow id already existed. */
  started: boolean;
  workflowId: string;
  /** Handle to the new run, or to the existing (latest) run when `started` is `false`. */
  handle: WorkflowHandle<T>;
}

export interface TemporalHealthResult {
  status: 'up' | 'down';
  details?: Record<string, unknown>;
}

const silent: Required<TemporalLogger> = {
  log: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** How long a replaced connection stays open for calls already using it. */
const RETIRED_CONNECTION_DRAIN_MS = 60_000;

/**
 * One shared, lazily-connected Temporal `Client` for the whole app.
 *
 * - the first call connects; concurrent first calls share one connect attempt;
 * - a failed connect is not cached, so the next call tries again;
 * - a call that fails with a connection-level error drops the cached client
 *   (closing its connection) so the next call reconnects;
 * - `onModuleDestroy` closes the connection on application shutdown.
 *
 * Use `getClient()` for the full SDK surface, or the helpers below for the
 * common start/signal paths with reconnect handling built in.
 */
export class TemporalClient implements OnModuleInit, OnModuleDestroy {
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private closed = false;
  private readonly resolved: ResolvedConnectionOptions;
  private readonly factory: TemporalClientFactory;
  private readonly clientOptions: TemporalClientExtraOptions;
  private readonly logger: Required<TemporalLogger>;
  private readonly lazy: boolean;

  constructor(options: TemporalModuleOptions = {}) {
    this.resolved = resolveConnectionOptions(options);
    this.factory = options.clientFactory ?? defaultTemporalClientFactory;
    this.clientOptions = options.clientOptions ?? {};
    this.logger = { ...silent, ...(options.logger ?? {}) } as Required<TemporalLogger>;
    this.lazy = options.lazy ?? true;
  }

  /** Create a standalone instance outside DI (scripts, workers, tests). */
  static create(options: TemporalModuleOptions = {}): TemporalClient {
    return new TemporalClient(options);
  }

  get address(): string {
    return this.resolved.address;
  }

  get namespace(): string {
    return this.resolved.namespace;
  }

  /** Whether a client is currently connected (no connect attempt is made). */
  get isConnected(): boolean {
    return this.client !== null;
  }

  async onModuleInit(): Promise<void> {
    if (!this.lazy) {
      await this.getClient();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  /** The shared SDK client, connecting on first use. */
  async getClient(): Promise<Client> {
    if (this.closed) {
      throw new Error('TemporalClient has been closed');
    }
    if (this.client) return this.client;
    if (!this.connecting) {
      const attempt = (async () => {
        this.logger.info(
          `Connecting to Temporal at ${this.resolved.address} (namespace: ${this.resolved.namespace})`,
        );
        const client = await this.factory(this.resolved, this.clientOptions);
        if (this.closed) {
          await closeClient(client);
          throw new Error('TemporalClient was closed while connecting');
        }
        this.client = client;
        return client;
      })();
      this.connecting = attempt;
      // Clear the in-flight marker either way: success caches `client`, failure
      // must not be cached so the next call reconnects.
      attempt.then(
        () => {
          if (this.connecting === attempt) this.connecting = null;
        },
        (error: unknown) => {
          if (this.connecting === attempt) this.connecting = null;
          this.logger.error('Failed to connect to Temporal', error);
        },
      );
    }
    return this.connecting;
  }

  /**
   * Run `fn` with the shared client. A connection-level failure drops the
   * cached client so the next call reconnects; the error is rethrown.
   */
  async withClient<R>(fn: (client: Client) => Promise<R> | R): Promise<R> {
    const client = await this.getClient();
    try {
      return await fn(client);
    } catch (error) {
      if (isConnectionError(error)) {
        await this.reset(client);
      }
      throw error;
    }
  }

  /** `client.workflow.start`, with reconnect handling. */
  async start<T extends Workflow>(
    workflowType: string | T,
    options: WorkflowStartOptions<T>,
  ): Promise<WorkflowHandle<T>> {
    return this.withClient((client) => client.workflow.start(workflowType, options));
  }

  /**
   * Start a workflow, treating "a run with this id already exists"
   * (`WorkflowExecutionAlreadyStartedError`) as success. Returns the handle to
   * the new run, or to the existing run with `started: false`. Combine with
   * `workflowIdReusePolicy` to choose whether a *completed* run also blocks a
   * new start (`REJECT_DUPLICATE`) or only a running one (the default).
   */
  async startIdempotent<T extends Workflow>(
    workflowType: string | T,
    options: WorkflowStartOptions<T>,
  ): Promise<StartIdempotentResult<T>> {
    return this.withClient(async (client) => {
      try {
        const handle = await client.workflow.start(workflowType, options);
        return { started: true, workflowId: options.workflowId, handle };
      } catch (error) {
        if (!isWorkflowAlreadyStartedError(error)) throw error;
        this.logger.info(`Workflow ${options.workflowId} already started`);
        return {
          started: false,
          workflowId: options.workflowId,
          handle: client.workflow.getHandle<T>(options.workflowId),
        };
      }
    });
  }

  /** `client.workflow.execute` — start and await the result. */
  async execute<T extends Workflow>(
    workflowType: string | T,
    options: WorkflowStartOptions<T>,
  ): Promise<WorkflowResultType<T>> {
    return this.withClient((client) => client.workflow.execute(workflowType, options));
  }

  /** `client.workflow.signalWithStart` — signal a workflow, starting it first if needed. */
  async signalWithStart<T extends Workflow, SA extends any[] = []>(
    workflowType: string | T,
    options: WorkflowSignalWithStartOptions<SA> & { args?: Parameters<T> | unknown[] },
  ): Promise<WorkflowHandle<T>> {
    return this.withClient(
      (client) =>
        client.workflow.signalWithStart<T, SA>(
          workflowType,
          options as Parameters<typeof client.workflow.signalWithStart<T, SA>>[1],
        ) as Promise<WorkflowHandle<T>>,
    );
  }

  /** A handle to an existing workflow (no RPC is made until you use it). */
  async getHandle<T extends Workflow = Workflow>(
    workflowId: string,
    runId?: string,
  ): Promise<WorkflowHandle<T>> {
    const client = await this.getClient();
    return client.workflow.getHandle<T>(workflowId, runId);
  }

  /** Ping the frontend (`GetSystemInfo`). Never throws. */
  async checkHealth(): Promise<TemporalHealthResult> {
    const startedAt = performance.now();
    try {
      await this.withClient((client) => client.workflowService.getSystemInfo({}));
      return {
        status: 'up',
        details: {
          address: this.resolved.address,
          namespace: this.resolved.namespace,
          latencyMs: Math.round(performance.now() - startedAt),
        },
      };
    } catch (error) {
      return {
        status: 'down',
        details: {
          address: this.resolved.address,
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  /**
   * Drop the cached client; the next call reconnects. The old connection is not
   * closed straight away: calls still running on it and workflow handles already
   * handed out keep working (gRPC recovers from transient failures on its own),
   * and it is closed after a drain period, or at once by `close()`.
   */
  async reset(expected?: Client): Promise<void> {
    const current = this.client;
    if (!current || (expected && current !== expected)) return;
    this.client = null;
    this.logger.warn('Temporal connection failed; will reconnect on next use');
    this.retire(current);
  }

  private readonly retired = new Map<Client, ReturnType<typeof setTimeout>>();

  private retire(client: Client): void {
    const timer = setTimeout(() => {
      this.retired.delete(client);
      void closeClient(client);
    }, RETIRED_CONNECTION_DRAIN_MS);
    (timer as { unref?: () => void }).unref?.();
    this.retired.set(client, timer);
  }

  /** Close the connection. Further calls throw. */
  async close(): Promise<void> {
    this.closed = true;
    for (const [client, timer] of this.retired) {
      clearTimeout(timer);
      void closeClient(client);
    }
    this.retired.clear();
    const pending = this.connecting;
    const current = this.client;
    this.client = null;
    this.connecting = null;
    if (current) await closeClient(current);
    // A connect in flight closes its own client once it sees `closed`.
    await pending?.catch(() => undefined);
  }
}

const closeClient = async (client: Client): Promise<void> => {
  try {
    await client.connection?.close();
  } catch {
    // best effort — the connection may already be gone
  }
};

export type { TemporalConnectionOptions };
