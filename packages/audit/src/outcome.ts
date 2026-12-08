import { AuditOutcome } from './interfaces';
import { MAX_REASON_LENGTH } from './constants';

const DENIED_CODES = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED', 'FORBIDDEN']);

const numeric = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;

/** Best-effort HTTP status of a thrown error (HttpException, ApplicationException, GraphQLError). */
export const statusOfError = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    getStatus?: () => unknown;
    extensions?: { http?: { status?: unknown }; code?: unknown };
    originalError?: unknown;
  };
  const direct =
    numeric(candidate.status) ??
    numeric(candidate.statusCode) ??
    numeric(typeof candidate.getStatus === 'function' ? candidate.getStatus() : undefined) ??
    numeric(candidate.code) ??
    numeric(candidate.extensions?.http?.status);
  if (direct !== undefined) {
    return direct;
  }
  const code = candidate.extensions?.code ?? candidate.code;
  if (typeof code === 'string') {
    const upper = code.toUpperCase();
    if (upper === 'UNAUTHENTICATED' || upper === 'UNAUTHORIZED') return 401;
    if (upper === 'FORBIDDEN') return 403;
  }
  if (candidate.originalError && candidate.originalError !== error) {
    return statusOfError(candidate.originalError);
  }
  return undefined;
};

const isDeniedStatus = (status: number | undefined): boolean => status === 401 || status === 403;

/** DENIED for 401/403-shaped errors, FAILURE for everything else. */
export const outcomeOfError = (error: unknown): AuditOutcome => {
  if (isDeniedStatus(statusOfError(error))) {
    return AuditOutcome.DENIED;
  }
  const code = (error as { extensions?: { code?: unknown } } | undefined)?.extensions?.code;
  if (typeof code === 'string' && DENIED_CODES.has(code.toUpperCase())) {
    return AuditOutcome.DENIED;
  }
  return AuditOutcome.FAILURE;
};

/** Outcome of a handler that returned a `Response` rather than throwing. */
export const outcomeOfResponse = (response: Response): AuditOutcome => {
  if (isDeniedStatus(response.status)) {
    return AuditOutcome.DENIED;
  }
  return response.status >= 400 ? AuditOutcome.FAILURE : AuditOutcome.SUCCESS;
};

export const capReason = (reason: string): string =>
  reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason;

export const reasonOfError = (error: unknown): string => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return capReason(message || 'Unknown error');
};
