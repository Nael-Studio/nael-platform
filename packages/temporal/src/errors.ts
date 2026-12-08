/**
 * Error classification helpers. They match by class *name* (and gRPC status
 * code) instead of `instanceof`, so they keep working when the app and this
 * package resolve different copies of `@temporalio/*`, and so the client entry
 * never has to load the SDK just to classify an error.
 */

const GRPC_ALREADY_EXISTS = 6;
const GRPC_UNAVAILABLE = 14;

const chain = (error: unknown): unknown[] => {
  const out: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    out.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return out;
};

const nameOf = (error: unknown): string | undefined =>
  error && typeof error === 'object' ? (error as { name?: string }).name : undefined;

const codeOf = (error: unknown): unknown =>
  error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;

/**
 * `true` when starting a workflow failed because one with that id is already
 * running (or, under `REJECT_DUPLICATE`, already ran): the SDK's typed
 * `WorkflowExecutionAlreadyStartedError`, or a raw gRPC `ALREADY_EXISTS`.
 */
export const isWorkflowAlreadyStartedError = (error: unknown): boolean =>
  chain(error).some(
    (e) => nameOf(e) === 'WorkflowExecutionAlreadyStartedError' || codeOf(e) === GRPC_ALREADY_EXISTS,
  );

/**
 * `true` when creating a schedule failed because the id is taken. The SDK
 * raises a typed `ScheduleAlreadyRunning` (a plain `Error` subclass with no
 * `code`), so a gRPC status check alone never matches — both are recognised.
 */
export const isScheduleAlreadyRunningError = (error: unknown): boolean =>
  chain(error).some(
    (e) => nameOf(e) === 'ScheduleAlreadyRunning' || codeOf(e) === GRPC_ALREADY_EXISTS,
  );

/** `true` when the workflow (or run) does not exist. */
export const isWorkflowNotFoundError = (error: unknown): boolean =>
  chain(error).some((e) => nameOf(e) === 'WorkflowNotFoundError');

/** `true` when the schedule does not exist. */
export const isScheduleNotFoundError = (error: unknown): boolean =>
  chain(error).some((e) => nameOf(e) === 'ScheduleNotFoundError');

/**
 * `true` for failures that mean the connection itself is unusable (initial
 * connect failed, transport broke, server unreachable) — the client drops its
 * cached connection on these so the next call reconnects.
 */
export const isConnectionError = (error: unknown): boolean =>
  chain(error).some((e) => {
    const name = nameOf(e);
    return (
      name === 'TransportError' ||
      name === 'ConnectionError' ||
      codeOf(e) === GRPC_UNAVAILABLE ||
      (e instanceof Error && /ECONNREFUSED|failed to connect|connection refused/i.test(e.message))
    );
  });
