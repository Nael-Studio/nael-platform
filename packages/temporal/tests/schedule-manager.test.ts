import { beforeEach, describe, expect, it } from 'bun:test';
import { ScheduleManager, TemporalClient, SCHEDULE_OWNER_MEMO_KEY } from '../src';
import { createFakeClient, FakeScheduleAlreadyRunning, type FakeClient } from './fakes';

const DEF = {
  scheduleId: 'ado-sync-schedule',
  taskQueue: 'sync-worker',
  workflowType: 'azureDevOpsSyncWorkflow',
  interval: '30m',
} as const;

let fake: FakeClient;
let creates: any[];

beforeEach(() => {
  fake = createFakeClient();
  creates = [];
  fake.scheduleCreate = async (options) => {
    creates.push(options);
  };
});

const failCreateFor = (ids: string[], makeError: () => unknown = () => new FakeScheduleAlreadyRunning()) => {
  fake.scheduleCreate = async (options) => {
    creates.push(options);
    if (ids.includes(options.scheduleId)) throw makeError();
  };
};

describe('ScheduleManager.upsert — creating', () => {
  it('creates the schedule with interval, action and default SKIP overlap', async () => {
    const manager = new ScheduleManager(fake.client);
    expect(await manager.upsert(DEF)).toBe('created');
    expect(creates[0]).toEqual({
      scheduleId: 'ado-sync-schedule',
      spec: { intervals: [{ every: '30m' }] },
      policies: { overlap: 'SKIP' },
      action: {
        type: 'startWorkflow',
        workflowType: 'azureDevOpsSyncWorkflow',
        args: [],
        taskQueue: 'sync-worker',
      },
    });
  });

  it('includes a phase offset only when given', async () => {
    const manager = new ScheduleManager(fake.client);
    await manager.upsert({ ...DEF, offset: '6h' });
    await manager.upsert({ ...DEF, scheduleId: 'b' });
    expect(creates[0].spec.intervals[0]).toEqual({ every: '30m', offset: '6h' });
    expect(creates[1].spec.intervals[0]).toEqual({ every: '30m' });
  });

  it('supports cron, args, overlap, workflowId and extra policies', async () => {
    const manager = new ScheduleManager(fake.client);
    await manager.upsert({
      scheduleId: 'nightly',
      taskQueue: 'q',
      workflowType: 'wf',
      cron: '0 2 * * *',
      args: [{ full: true }],
      overlap: 'BUFFER_ONE',
      workflowId: 'nightly-run',
      policies: { catchupWindow: '5m' },
    });
    expect(creates[0]).toMatchObject({
      spec: { cronExpressions: ['0 2 * * *'] },
      policies: { overlap: 'BUFFER_ONE', catchupWindow: '5m' },
      action: { args: [{ full: true }], workflowId: 'nightly-run' },
    });
  });

  it('rejects a definition without any timing', async () => {
    const manager = new ScheduleManager(fake.client);
    await expect(
      manager.upsert({ scheduleId: 'x', taskQueue: 'q', workflowType: 'wf' }),
    ).rejects.toThrow('needs an interval');
  });

  it('stamps the owner memo', async () => {
    const manager = new ScheduleManager(fake.client, { owner: 'sync-worker' });
    await manager.upsert({ ...DEF, memo: { team: 'a' } });
    expect(creates[0].memo).toEqual({ team: 'a', [SCHEDULE_OWNER_MEMO_KEY]: 'sync-worker' });
  });
});

describe('ScheduleManager.upsert — already exists', () => {
  const recognised: Array<[string, () => unknown]> = [
    ['typed ScheduleAlreadyRunning', () => new FakeScheduleAlreadyRunning()],
    ['gRPC ALREADY_EXISTS', () => Object.assign(new Error('exists'), { code: 6 })],
  ];

  for (const [label, makeError] of recognised) {
    it(`updates in place on ${label}`, async () => {
      failCreateFor([DEF.scheduleId], makeError);
      const manager = new ScheduleManager(fake.client);
      expect(await manager.upsert({ ...DEF, offset: '5m', args: [1] })).toBe('updated');
      expect(fake.scheduleUpdates).toHaveLength(1);
      const { id, value } = fake.scheduleUpdates[0]!;
      expect(id).toBe(DEF.scheduleId);
      expect(value).toEqual({
        note: 'kept',
        spec: { intervals: [{ every: '30m', offset: '5m' }] },
        policies: { catchupWindow: '1m', overlap: 'SKIP' },
        action: {
          type: 'startWorkflow',
          workflowType: 'azureDevOpsSyncWorkflow',
          args: [1],
          taskQueue: 'sync-worker',
        },
      });
    });
  }

  it('rethrows other create failures without updating', async () => {
    failCreateFor([DEF.scheduleId], () => new Error('permission denied'));
    const manager = new ScheduleManager(fake.client);
    await expect(manager.upsert(DEF)).rejects.toThrow('permission denied');
    expect(fake.scheduleUpdates).toHaveLength(0);
  });
});

describe('ScheduleManager.upsertAll', () => {
  it('keeps going after an existing schedule so later ones are still created', async () => {
    failCreateFor(['a']);
    const manager = new ScheduleManager(fake.client);
    const result = await manager.upsertAll([
      { ...DEF, scheduleId: 'a' },
      { ...DEF, scheduleId: 'b' },
    ]);
    expect(result).toEqual({ upserted: ['a', 'b'], removed: [] });
    expect(creates.map((c) => c.scheduleId)).toEqual(['a', 'b']);
    expect(fake.scheduleUpdates.map((u) => u.id)).toEqual(['a']);
  });

  it('stops at the first real failure', async () => {
    failCreateFor(['a'], () => new Error('boom'));
    const manager = new ScheduleManager(fake.client);
    await expect(
      manager.upsertAll([
        { ...DEF, scheduleId: 'a' },
        { ...DEF, scheduleId: 'b' },
      ]),
    ).rejects.toThrow('boom');
    expect(creates.map((c) => c.scheduleId)).toEqual(['a']);
  });

  it('rejects duplicate ids before touching Temporal', async () => {
    const manager = new ScheduleManager(fake.client);
    await expect(manager.upsertAll([DEF, DEF])).rejects.toThrow('Duplicate schedule id');
    expect(creates).toHaveLength(0);
  });

  it('removeUndeclared: true prunes only schedules owned by this manager', async () => {
    fake.scheduleList = [
      { scheduleId: 'old-mine', memo: { [SCHEDULE_OWNER_MEMO_KEY]: 'sync' } },
      { scheduleId: 'old-theirs', memo: { [SCHEDULE_OWNER_MEMO_KEY]: 'other' } },
      { scheduleId: 'manual' },
    ];
    const manager = new ScheduleManager(fake.client, { owner: 'sync' });
    const result = await manager.upsertAll([DEF], { removeUndeclared: true });
    expect(result.removed).toEqual(['old-mine']);
    expect(fake.scheduleList.map((s) => s.scheduleId).sort()).toEqual(
      ['ado-sync-schedule', 'manual', 'old-theirs'].sort(),
    );
  });

  it('removeUndeclared: true without an owner is refused', async () => {
    const manager = new ScheduleManager(fake.client);
    await expect(manager.upsertAll([DEF], { removeUndeclared: true })).rejects.toThrow('requires an `owner`');
  });

  it('removeUndeclared with a prefix / RegExp / predicate match', async () => {
    fake.scheduleList = [{ scheduleId: 'sync-a' }, { scheduleId: 'sync-b' }, { scheduleId: 'other' }];
    const manager = new ScheduleManager(fake.client);
    const result = await manager.upsertAll([{ ...DEF, scheduleId: 'sync-a' }], {
      removeUndeclared: { match: 'sync-' },
    });
    expect(result.removed).toEqual(['sync-b']);

    fake.scheduleList.push({ scheduleId: 'x-1' }, { scheduleId: 'x-2' });
    expect((await manager.upsertAll([], { removeUndeclared: { match: /^x-1$/ } })).removed).toEqual(['x-1']);
    expect((await manager.upsertAll([], { removeUndeclared: { match: (id) => id === 'x-2' } })).removed).toEqual(['x-2']);
  });

  it('remove() returns false for a missing schedule', async () => {
    const manager = new ScheduleManager(fake.client);
    expect(await manager.remove('missing')).toBe(false);
  });
});

describe('ScheduleManager client sources', () => {
  it('accepts a TemporalClient and a client provider function', async () => {
    const viaWrapper = new ScheduleManager(new TemporalClient({ clientFactory: async () => fake.client }));
    await viaWrapper.upsert(DEF);
    const viaFn = new ScheduleManager(async () => fake.client);
    await viaFn.upsert({ ...DEF, scheduleId: 'two' });
    expect(creates.map((c) => c.scheduleId)).toEqual([DEF.scheduleId, 'two']);
  });
});
