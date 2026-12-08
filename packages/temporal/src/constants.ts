/** DI token for the normalized `TemporalModule` options. */
export const TEMPORAL_MODULE_OPTIONS = Symbol.for('nl-framework:temporal:options');

/** Class-level metadata written by `@Activities()`. */
export const ACTIVITIES_METADATA_KEY = Symbol.for('nl-framework:temporal:activities');

/** Method-level metadata written by `@Activity()`. */
export const ACTIVITY_METADATA_KEY = Symbol.for('nl-framework:temporal:activity');

/** Memo key the `ScheduleManager` stamps on schedules it owns. */
export const SCHEDULE_OWNER_MEMO_KEY = 'nlFrameworkScheduleOwner';

export const DEFAULT_TEMPORAL_ADDRESS = 'localhost:7233';
export const DEFAULT_TEMPORAL_NAMESPACE = 'default';

/** Environment variables read when an option is not given explicitly. */
export const TEMPORAL_ENV = {
  address: 'TEMPORAL_ADDRESS',
  namespace: 'TEMPORAL_NAMESPACE',
  apiKey: 'TEMPORAL_API_KEY',
} as const;
