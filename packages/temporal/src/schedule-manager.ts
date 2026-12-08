import type {
  Client,
  IntervalSpec,
  ScheduleOptions,
  ScheduleOverlapPolicy,
  ScheduleSpec,
} from '@temporalio/client';
import { SCHEDULE_OWNER_MEMO_KEY } from './constants';
import { isScheduleAlreadyRunningError, isScheduleNotFoundError } from './errors';
import type { TemporalLogger } from './interfaces';
import { TemporalClient } from './temporal-client';

type Duration = IntervalSpec['every'];

export interface ScheduleDefinition {
  /** Unique schedule id (e.g. `"azure-devops-sync-schedule"`). */
  scheduleId: string;
  /** Task queue the scheduled workflow runs on. */
  taskQueue: string;
  /** Workflow type name (the exported workflow function's name). */
  workflowType: string;
  /** Workflow arguments. Default `[]`. */
  args?: unknown[];
  /** Fire every `interval` (e.g. `"15m"`, `"1d"`). One of `interval` / `cron` / `spec` is required. */
  interval?: Duration;
  /**
   * Phase offset within the interval — `"6h"` on a `"1d"` interval fires at
   * 06:00 UTC rather than midnight. Use it to stagger schedules that read the
   * same data, so a dependent sweep runs after its source refreshes.
   */
  offset?: Duration;
  /** Cron expression(s), as an alternative to `interval`. */
  cron?: string | string[];
  /** Full SDK spec, merged over the one built from `interval`/`offset`/`cron`. */
  spec?: ScheduleSpec;
  /** Overlap policy. Default `SKIP`. */
  overlap?: ScheduleOverlapPolicy;
  /** Workflow id for the started runs. Temporal appends the fire time. */
  workflowId?: string;
  /** Extra `ScheduleOptions.policies` (catchupWindow, pauseOnFailure). */
  policies?: Omit<NonNullable<ScheduleOptions['policies']>, 'overlap'>;
  /** Free-form memo stored on the schedule. */
  memo?: Record<string, unknown>;
}

export interface ScheduleManagerOptions {
  /**
   * Stamp schedules created by this manager with an owner memo
   * (`nlFrameworkScheduleOwner`). Pruning with `removeUndeclared: true` only
   * ever deletes schedules carrying this same owner, so one worker cannot
   * remove another's schedules.
   */
  owner?: string;
  logger?: TemporalLogger;
}

export interface UpsertAllOptions {
  /**
   * After upserting, delete schedules that are not in `definitions`:
   * - `true` — schedules stamped with this manager's `owner` (requires `owner`);
   * - `{ match }` — schedules whose id matches a prefix, RegExp or predicate.
   * Default `false`.
   */
  removeUndeclared?: boolean | { match: string | RegExp | ((scheduleId: string) => boolean) };
}

export interface UpsertAllResult {
  upserted: string[];
  removed: string[];
}

type ClientSource = TemporalClient | Client | (() => Promise<Client>);

const silent: Required<TemporalLogger> = {
  log: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Idempotent create-or-update of Temporal schedules. Re-running a schedule
 * registration script (or booting a worker) updates existing schedules in place
 * instead of failing, so newly added definitions are always created.
 */
export class ScheduleManager {
  private readonly logger: Required<TemporalLogger>;

  constructor(
    private readonly source: ClientSource,
    private readonly options: ScheduleManagerOptions = {},
  ) {
    this.logger = { ...silent, ...(options.logger ?? {}) } as Required<TemporalLogger>;
  }

  get owner(): string | undefined {
    return this.options.owner;
  }

  /** Create the schedule, or update it in place when it already exists. */
  async upsert(definition: ScheduleDefinition): Promise<'created' | 'updated'> {
    const client = await this.client();
    const body = this.buildSchedule(definition);

    try {
      await client.schedule.create({ scheduleId: definition.scheduleId, ...body });
      this.logger.info(`Schedule "${definition.scheduleId}" created.`);
      return 'created';
    } catch (error) {
      if (!isScheduleAlreadyRunningError(error)) {
        this.logger.error(`Failed to create schedule "${definition.scheduleId}"`, error);
        throw error;
      }
    }

    this.logger.info(`Schedule "${definition.scheduleId}" already exists. Updating...`);
    const handle = client.schedule.getHandle(definition.scheduleId);
    await handle.update((previous) => ({
      ...previous,
      spec: body.spec,
      policies: { ...(previous.policies ?? {}), ...body.policies },
      action: body.action,
    }) as never);
    this.logger.info(`Schedule "${definition.scheduleId}" updated.`);
    return 'updated';
  }

  /**
   * Upsert every definition in order (stops at the first real failure), then
   * optionally prune schedules that are no longer declared.
   */
  async upsertAll(
    definitions: ScheduleDefinition[],
    options: UpsertAllOptions = {},
  ): Promise<UpsertAllResult> {
    const seen = new Set<string>();
    for (const definition of definitions) {
      if (seen.has(definition.scheduleId)) {
        throw new Error(`Duplicate schedule id "${definition.scheduleId}"`);
      }
      seen.add(definition.scheduleId);
    }

    const upserted: string[] = [];
    for (const definition of definitions) {
      await this.upsert(definition);
      upserted.push(definition.scheduleId);
    }

    const removed = options.removeUndeclared
      ? await this.removeUndeclared(seen, options.removeUndeclared)
      : [];

    return { upserted, removed };
  }

  /** Delete one schedule. Returns `false` when it did not exist. */
  async remove(scheduleId: string): Promise<boolean> {
    const client = await this.client();
    try {
      await client.schedule.getHandle(scheduleId).delete();
      this.logger.info(`Schedule "${scheduleId}" deleted.`);
      return true;
    } catch (error) {
      if (isScheduleNotFoundError(error)) return false;
      throw error;
    }
  }

  private async removeUndeclared(
    declared: Set<string>,
    mode: NonNullable<UpsertAllOptions['removeUndeclared']>,
  ): Promise<string[]> {
    let isManaged: (scheduleId: string, memo: Record<string, unknown> | undefined) => boolean;
    if (mode === true) {
      const owner = this.options.owner;
      if (!owner) {
        throw new Error(
          'ScheduleManager: removeUndeclared: true requires an `owner`, or pass { match } to select schedules by id',
        );
      }
      isManaged = (_id, memo) => memo?.[SCHEDULE_OWNER_MEMO_KEY] === owner;
    } else if (mode !== false) {
      const { match } = mode;
      isManaged =
        typeof match === 'string'
          ? (id) => id.startsWith(match)
          : match instanceof RegExp
            ? (id) => match.test(id)
            : (id) => match(id);
    } else {
      return [];
    }

    const client = await this.client();
    const stale: string[] = [];
    for await (const summary of client.schedule.list()) {
      const { scheduleId, memo } = summary as { scheduleId: string; memo?: Record<string, unknown> };
      if (!declared.has(scheduleId) && isManaged(scheduleId, memo)) {
        stale.push(scheduleId);
      }
    }

    const removed: string[] = [];
    for (const scheduleId of stale) {
      if (await this.remove(scheduleId)) removed.push(scheduleId);
    }
    return removed;
  }

  /** The `ScheduleOptions` (minus id) a definition maps to. Exposed for tests. */
  buildSchedule(definition: ScheduleDefinition): Omit<ScheduleOptions, 'scheduleId'> {
    const spec: ScheduleSpec = {};
    if (definition.interval !== undefined) {
      spec.intervals = [
        {
          every: definition.interval,
          ...(definition.offset !== undefined ? { offset: definition.offset } : {}),
        },
      ];
    }
    if (definition.cron !== undefined) {
      spec.cronExpressions = Array.isArray(definition.cron) ? definition.cron : [definition.cron];
    }
    Object.assign(spec, definition.spec ?? {});
    if (!spec.intervals?.length && !spec.cronExpressions?.length && !spec.calendars?.length) {
      throw new Error(
        `Schedule "${definition.scheduleId}" needs an interval, cron expression or spec`,
      );
    }

    const memo = {
      ...(definition.memo ?? {}),
      ...(this.options.owner ? { [SCHEDULE_OWNER_MEMO_KEY]: this.options.owner } : {}),
    };

    return {
      spec,
      policies: { ...(definition.policies ?? {}), overlap: definition.overlap ?? 'SKIP' },
      action: {
        type: 'startWorkflow',
        workflowType: definition.workflowType,
        args: definition.args ?? [],
        taskQueue: definition.taskQueue,
        ...(definition.workflowId ? { workflowId: definition.workflowId } : {}),
      },
      ...(Object.keys(memo).length ? { memo } : {}),
    } as Omit<ScheduleOptions, 'scheduleId'>;
  }

  private async client(): Promise<Client> {
    const source = this.source;
    if (source instanceof TemporalClient) return source.getClient();
    if (typeof source === 'function') return source();
    return source;
  }
}
