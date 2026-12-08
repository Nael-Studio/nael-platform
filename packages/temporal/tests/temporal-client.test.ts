import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  TemporalClient,
  isConnectionError,
  isScheduleAlreadyRunningError,
  isWorkflowAlreadyStartedError,
  resolveConnectionOptions,
  temporalIndicator,
} from '../src';
import { createFakeSdk, FakeAlreadyStarted, type FakeSdk } from './fakes';

const ENV_KEYS = ['TEMPORAL_ADDRESS', 'TEMPORAL_NAMESPACE', 'TEMPORAL_API_KEY'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('resolveConnectionOptions', () => {
  it('defaults to localhost:7233 / default', () => {
    const resolved = resolveConnectionOptions();
    expect(resolved.address).toBe('localhost:7233');
    expect(resolved.namespace).toBe('default');
    expect(resolved.connection).toEqual({ address: 'localhost:7233' });
  });

  it('falls back to env vars, explicit options win', () => {
    process.env.TEMPORAL_ADDRESS = 'env:7233';
    process.env.TEMPORAL_NAMESPACE = 'env-ns';
    expect(resolveConnectionOptions().address).toBe('env:7233');
    expect(resolveConnectionOptions().namespace).toBe('env-ns');
    expect(resolveConnectionOptions({ address: 'x:1', namespace: 'y' })).toMatchObject({
      address: 'x:1',
      namespace: 'y',
    });
  });

  it('enables TLS when an API key is set, unless tls is given', () => {
    expect(resolveConnectionOptions({ apiKey: 'k' }).connection).toEqual({
      address: 'localhost:7233',
      apiKey: 'k',
      tls: true,
    });
    expect(resolveConnectionOptions({ apiKey: 'k', tls: false }).connection.tls).toBe(false);
  });
});

describe('error classification', () => {
  it('recognises already-started by name, code and cause', () => {
    expect(isWorkflowAlreadyStartedError(new FakeAlreadyStarted('a'))).toBe(true);
    expect(isWorkflowAlreadyStartedError(Object.assign(new Error('x'), { code: 6 }))).toBe(true);
    expect(isWorkflowAlreadyStartedError(new Error('x', { cause: new FakeAlreadyStarted('a') }))).toBe(true);
    expect(isWorkflowAlreadyStartedError(new Error('boom'))).toBe(false);
  });

  it('recognises ScheduleAlreadyRunning (typed, no code) and gRPC ALREADY_EXISTS', () => {
    const typed = new Error('dup');
    typed.name = 'ScheduleAlreadyRunning';
    expect(isScheduleAlreadyRunningError(typed)).toBe(true);
    expect(isScheduleAlreadyRunningError({ code: 6 })).toBe(true);
    expect(isScheduleAlreadyRunningError(new Error('other'))).toBe(false);
  });

  it('recognises connection failures', () => {
    expect(isConnectionError(Object.assign(new Error('x'), { code: 14 }))).toBe(true);
    expect(isConnectionError(new Error('connect ECONNREFUSED 127.0.0.1:7233'))).toBe(true);
    const transport = new Error('t');
    transport.name = 'TransportError';
    expect(isConnectionError(transport)).toBe(true);
    expect(isConnectionError(new FakeAlreadyStarted('a'))).toBe(false);
  });
});

describe('TemporalClient', () => {
  let sdk: FakeSdk;
  let client: TemporalClient;

  beforeEach(() => {
    sdk = createFakeSdk();
    client = new TemporalClient({ address: 'temporal:7233', namespace: 'ns', clientFactory: sdk.factory });
  });

  it('connects lazily, once, and shares concurrent first calls', async () => {
    expect(sdk.connectCalls).toBe(0);
    expect(client.isConnected).toBe(false);
    sdk.connectDelayMs = 10;
    const [a, b] = await Promise.all([client.getClient(), client.getClient()]);
    expect(a).toBe(b);
    expect(sdk.connectCalls).toBe(1);
    expect(client.isConnected).toBe(true);
    await client.getClient();
    expect(sdk.connectCalls).toBe(1);
  });

  it('passes resolved options to the factory', async () => {
    let seen: unknown;
    const c = new TemporalClient({
      address: 'a:1',
      namespace: 'n',
      clientOptions: { identity: 'api' },
      clientFactory: async (resolved, extra) => {
        seen = { resolved, extra };
        return sdk.factory(resolved, extra);
      },
    });
    await c.getClient();
    expect(seen).toEqual({
      resolved: { address: 'a:1', namespace: 'n', connection: { address: 'a:1' } },
      extra: { identity: 'api' },
    });
  });

  it('does not cache a failed connect — the next call reconnects', async () => {
    sdk.failConnects = 1;
    await expect(client.getClient()).rejects.toThrow('UNAVAILABLE');
    const c = await client.getClient();
    expect(c).toBe(sdk.clients[0]!.client);
    expect(sdk.connectCalls).toBe(2);
  });

  it('drops the client after a connection-level failure and reconnects', async () => {
    await client.getClient();
    sdk.clients[0]!.startImpl = async () => {
      throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
    };
    await expect(
      client.start('wf', { workflowId: 'w1', taskQueue: 'q', args: [] }),
    ).rejects.toThrow('UNAVAILABLE');
    // The old connection drains instead of closing under calls still using it.
    expect(sdk.clients[0]!.closed).toBe(false);
    expect(client.isConnected).toBe(false);

    await client.start('wf', { workflowId: 'w2', taskQueue: 'q', args: [] });
    expect(sdk.connectCalls).toBe(2);
    expect(sdk.clients[1]!.starts.map((s) => s.options.workflowId)).toEqual(['w2']);

    // close() closes retired connections at once.
    await client.close();
    expect(sdk.clients[0]!.closed).toBe(true);
  });

  it('keeps the client on non-connection errors', async () => {
    await client.getClient();
    sdk.clients[0]!.startImpl = async () => {
      throw new Error('bad input');
    };
    await expect(client.start('wf', { workflowId: 'w', taskQueue: 'q' })).rejects.toThrow('bad input');
    expect(client.isConnected).toBe(true);
    expect(sdk.clients[0]!.closed).toBe(false);
  });

  it('startIdempotent returns started: true on a fresh start', async () => {
    const result = await client.startIdempotent('wf', { workflowId: 'w1', taskQueue: 'q', args: [1] });
    expect(result.started).toBe(true);
    expect(result.workflowId).toBe('w1');
    expect(result.handle).toMatchObject({ workflowId: 'w1' });
    expect(sdk.clients[0]!.starts[0]).toEqual({
      type: 'wf',
      options: { workflowId: 'w1', taskQueue: 'q', args: [1] },
    });
  });

  it('startIdempotent treats WorkflowExecutionAlreadyStartedError as already running', async () => {
    await client.getClient();
    sdk.clients[0]!.startImpl = async (_t, options) => {
      throw new FakeAlreadyStarted(options.workflowId);
    };
    const result = await client.startIdempotent('wf', { workflowId: 'w1', taskQueue: 'q' });
    expect(result).toMatchObject({ started: false, workflowId: 'w1', handle: { workflowId: 'w1' } });
    expect(client.isConnected).toBe(true);
  });

  it('startIdempotent rethrows other errors', async () => {
    await client.getClient();
    sdk.clients[0]!.startImpl = async () => {
      throw new Error('nope');
    };
    await expect(client.startIdempotent('wf', { workflowId: 'w1', taskQueue: 'q' })).rejects.toThrow('nope');
  });

  it('execute, signalWithStart and getHandle delegate to the SDK client', async () => {
    expect(await client.execute('wf', { workflowId: 'e', taskQueue: 'q' })).toBe('result');
    const handle = await client.signalWithStart('wf', {
      workflowId: 's',
      taskQueue: 'q',
      signal: 'go',
      signalArgs: [1],
    });
    expect(handle).toMatchObject({ workflowId: 's' });
    expect(await client.getHandle('h')).toMatchObject({ workflowId: 'h' });
  });

  it('eager mode connects in onModuleInit and fails boot when unreachable', async () => {
    const eager = new TemporalClient({ lazy: false, clientFactory: sdk.factory });
    sdk.failConnects = 1;
    await expect(eager.onModuleInit()).rejects.toThrow();
    await eager.onModuleInit();
    expect(eager.isConnected).toBe(true);

    const lazy = new TemporalClient({ clientFactory: sdk.factory });
    await lazy.onModuleInit();
    expect(lazy.isConnected).toBe(false);
  });

  it('closes the connection on module destroy and refuses further use', async () => {
    await client.getClient();
    await client.onModuleDestroy();
    expect(sdk.clients[0]!.closed).toBe(true);
    await expect(client.getClient()).rejects.toThrow('closed');
  });

  it('closes a connection that finishes connecting after close()', async () => {
    sdk.connectDelayMs = 20;
    const pending = client.getClient();
    await client.close();
    await expect(pending).rejects.toThrow('closed while connecting');
    expect(sdk.clients[0]!.closed).toBe(true);
  });

  it('checkHealth reports up/down without throwing', async () => {
    expect((await client.checkHealth()).status).toBe('up');
    sdk.clients[0]!.systemInfoImpl = async () => {
      throw Object.assign(new Error('14 UNAVAILABLE'), { code: 14 });
    };
    const down = await client.checkHealth();
    expect(down.status).toBe('down');
    expect(down.details?.reason).toContain('UNAVAILABLE');
    // the failed ping dropped the connection; the next check reconnects
    expect((await client.checkHealth()).status).toBe('up');
    expect(sdk.connectCalls).toBe(2);
  });
});

describe('temporalIndicator', () => {
  it('reports down when no client is configured', async () => {
    const indicator = temporalIndicator();
    await indicator.bind({ resolve: async () => undefined });
    expect(await indicator.check()).toEqual({ status: 'down', details: { reason: 'not configured' } });
  });

  it('resolves the client from DI and pings it', async () => {
    const sdk = createFakeSdk();
    const client = new TemporalClient({ clientFactory: sdk.factory });
    const indicator = temporalIndicator({ name: 'workflows' });
    await indicator.bind({ resolve: async <T,>(token: unknown) => (token === TemporalClient ? client : undefined) as T });
    expect(indicator.name).toBe('workflows');
    expect((await indicator.check()).status).toBe('up');
  });
});
