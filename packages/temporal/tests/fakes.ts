import type { Client } from '@temporalio/client';
import type { TemporalClientFactory } from '../src';

export class FakeAlreadyStarted extends Error {
  constructor(public readonly workflowId: string) {
    super(`Workflow execution already started: ${workflowId}`);
    this.name = 'WorkflowExecutionAlreadyStartedError';
  }
}

export class FakeScheduleAlreadyRunning extends Error {
  constructor() {
    super('Schedule already running');
    this.name = 'ScheduleAlreadyRunning';
  }
}

export interface FakeSdk {
  factory: TemporalClientFactory;
  clients: FakeClient[];
  connectCalls: number;
  /** Make the next N connects fail. */
  failConnects: number;
  connectDelayMs: number;
}

export interface FakeClient {
  closed: boolean;
  starts: Array<{ type: unknown; options: any }>;
  startImpl?: (type: unknown, options: any) => Promise<unknown>;
  systemInfoImpl?: () => Promise<unknown>;
  scheduleCreate?: (options: any) => Promise<void>;
  scheduleList: Array<{ scheduleId: string; memo?: Record<string, unknown> }>;
  scheduleUpdates: Array<{ id: string; value: any }>;
  scheduleDeletes: string[];
  scheduleExisting: any;
  client: Client;
}

export const createFakeSdk = (): FakeSdk => {
  const sdk: FakeSdk = {
    clients: [],
    connectCalls: 0,
    failConnects: 0,
    connectDelayMs: 0,
    factory: async () => {
      sdk.connectCalls += 1;
      if (sdk.connectDelayMs) await new Promise((r) => setTimeout(r, sdk.connectDelayMs));
      if (sdk.failConnects > 0) {
        sdk.failConnects -= 1;
        const error = new Error('14 UNAVAILABLE: failed to connect');
        (error as Error & { code: number }).code = 14;
        throw error;
      }
      const fake = createFakeClient();
      sdk.clients.push(fake);
      return fake.client;
    },
  };
  return sdk;
};

export const createFakeClient = (): FakeClient => {
  const fake: FakeClient = {
    closed: false,
    starts: [],
    scheduleList: [],
    scheduleUpdates: [],
    scheduleDeletes: [],
    scheduleExisting: { spec: { intervals: [{ every: '1h' }] }, policies: { catchupWindow: '1m' }, note: 'kept' },
    client: undefined as unknown as Client,
  };
  const handle = (workflowId: string) => ({ workflowId, kind: 'handle' });
  fake.client = {
    connection: {
      close: async () => {
        fake.closed = true;
      },
    },
    workflowService: {
      getSystemInfo: async () => (fake.systemInfoImpl ? fake.systemInfoImpl() : {}),
    },
    workflow: {
      start: async (type: unknown, options: any) => {
        fake.starts.push({ type, options });
        if (fake.startImpl) await fake.startImpl(type, options);
        return handle(options.workflowId);
      },
      execute: async (type: unknown, options: any) => {
        fake.starts.push({ type, options });
        return 'result';
      },
      signalWithStart: async (type: unknown, options: any) => {
        fake.starts.push({ type, options });
        return handle(options.workflowId);
      },
      getHandle: (workflowId: string) => handle(workflowId),
    },
    schedule: {
      create: async (options: any) => {
        await fake.scheduleCreate?.(options);
        fake.scheduleList.push({ scheduleId: options.scheduleId, memo: options.memo });
      },
      getHandle: (id: string) => ({
        update: async (fn: (prev: any) => any) => {
          fake.scheduleUpdates.push({ id, value: fn(fake.scheduleExisting) });
        },
        delete: async () => {
          if (!fake.scheduleList.some((s) => s.scheduleId === id)) {
            const error = new Error('not found');
            error.name = 'ScheduleNotFoundError';
            throw error;
          }
          fake.scheduleDeletes.push(id);
          fake.scheduleList = fake.scheduleList.filter((s) => s.scheduleId !== id);
        },
      }),
      list: () =>
        (async function* () {
          for (const s of [...fake.scheduleList]) yield s;
        })(),
    },
  } as unknown as Client;
  return fake;
};
