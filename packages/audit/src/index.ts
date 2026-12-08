import 'reflect-metadata';

export { AuditModule, AuditBootstrap } from './module';
export { AuditService, type AuditCaptureRequest } from './audit.service';
export { Audit, NoAudit, getHandlerAuditMetadata, type HandlerAuditMetadata } from './decorators';
export { AuditActionCatalog, humanizeOperation, type ResolvedAuditAction } from './catalog';
export { normalizeAuditOptions, type NormalizedAuditOptions } from './options';
export {
  AuditOutcome,
  type AuditActor,
  type AuditActorKind,
  type AuditTarget,
  type AuditScope,
  type AuditChange,
  type AuditPayloadMode,
  type AuditSource,
  type AuditEvent,
  type AuditRecordInput,
  type AuditQuery,
  type AuditPage,
  type AuditStore,
  type AuditStoreFactory,
  type AuditCaptureContext,
  type AuditValueResolver,
  type AuditTargetSpec,
  type AuditActionOptions,
  type AuditActionDefinition,
  type AuditUnknownActionPolicy,
  type AuditCatalogOptions,
  type AuditGraphqlCaptureOptions,
  type AuditHttpCaptureOptions,
  type AuditRetentionOptions,
  type AuditPrincipal,
  type AuditModuleOptions,
  type AuditModuleAsyncOptions,
} from './interfaces';
export {
  AUDIT_OPTIONS,
  AUDIT_STORE,
  AUDIT_METADATA_KEY,
  NO_AUDIT_METADATA_KEY,
  DEFAULT_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
} from './constants';
export {
  redact,
  redactPayload,
  summarizePayload,
  isSensitiveKey,
  looksLikeCredential,
  maskUriCredentials,
  createRedactor,
  resolveRedactionOptions,
  DEFAULT_REDACT_KEYS,
  DEFAULT_REDACT_EXACT_KEYS,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_ARRAY_LENGTH,
  DEFAULT_MAX_STRING_LENGTH,
  DEFAULT_MAX_PAYLOAD_BYTES,
  REDACTED,
  type RedactionOptions,
  type RedactionInput,
  type RedactionResult,
  type ResolvedRedactionOptions,
  type Redactor,
} from './redaction';
export { outcomeOfError, outcomeOfResponse, statusOfError } from './outcome';
export {
  createAuditGraphqlInterceptor,
  createAuditHttpInterceptor,
  auditGraphqlInterceptor,
  auditHttpInterceptor,
} from './capture/interceptors';
export { withAuditOnDenied, type AuditOnDeniedOptions } from './capture/denied-guard';
export {
  getAuditCorrelationId,
  resolveActor,
  resolveClientIp,
  resolveCorrelationId,
  defaultMapActor,
  type RequestSources,
  type RequestFactOptions,
} from './capture/request-facts';
export { InMemoryAuditStore, type InMemoryAuditStoreOptions } from './stores/memory.store';
export { encodeAuditCursor, decodeAuditCursor, type AuditCursor } from './stores/query';
