import 'reflect-metadata';

// Client-side entry. Nothing here loads `@temporalio/worker`, and
// `@temporalio/client` is only imported (dynamically) on first connect.
export { TemporalModule } from './module';
export {
  TemporalClient,
  defaultTemporalClientFactory,
  type StartIdempotentResult,
  type TemporalHealthResult,
} from './temporal-client';
export {
  ScheduleManager,
  type ScheduleDefinition,
  type ScheduleManagerOptions,
  type UpsertAllOptions,
  type UpsertAllResult,
} from './schedule-manager';
export { temporalIndicator, type TemporalIndicatorOptions } from './health';
export {
  isWorkflowAlreadyStartedError,
  isScheduleAlreadyRunningError,
  isWorkflowNotFoundError,
  isScheduleNotFoundError,
  isConnectionError,
} from './errors';
export {
  resolveConnectionOptions,
  type TemporalConnectionOptions,
  type ResolvedConnectionOptions,
} from './connection-options';
export {
  Activities,
  Activity,
  collectActivities,
  getActivityNames,
  isActivitiesClass,
  type ActivitiesOptions,
  type ActivityFunction,
  type ActivityMap,
  type ActivityOptions,
  type ActivityResolver,
  type ActivitySource,
} from './activities';
export {
  inProcessWorkerReports,
  cacheStoreWorkerReports,
  createWorkerReporter,
  WORKER_REPORT_KEYS,
  type WorkerReport,
  type WorkerReportSink,
  type WorkerReportSource,
  type WorkerReportStore,
  type WorkerStatusSnapshot,
  type WorkerReporter,
  type WorkerReporterOptions,
  type CacheStoreWorkerReportsOptions,
} from './telemetry';
export type {
  TemporalModuleOptions,
  TemporalModuleAsyncOptions,
  TemporalClientFactory,
  TemporalClientExtraOptions,
  TemporalLogger,
} from './interfaces';
export {
  TEMPORAL_MODULE_OPTIONS,
  ACTIVITIES_METADATA_KEY,
  ACTIVITY_METADATA_KEY,
  SCHEDULE_OWNER_MEMO_KEY,
  DEFAULT_TEMPORAL_ADDRESS,
  DEFAULT_TEMPORAL_NAMESPACE,
  TEMPORAL_ENV,
} from './constants';
