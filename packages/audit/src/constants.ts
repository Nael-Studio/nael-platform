/** Normalized `AuditModuleOptions`. */
export const AUDIT_OPTIONS = Symbol.for('@nl-framework/audit/options');
/** The `AuditStore` in use. */
export const AUDIT_STORE = Symbol.for('@nl-framework/audit/store');

export const AUDIT_METADATA_KEY = Symbol.for('@nl-framework/audit/metadata');
export const NO_AUDIT_METADATA_KEY = Symbol.for('@nl-framework/audit/no-audit');

/** Where the per-request correlation id is parked (GraphQL context and ambient request context). */
export const AUDIT_CORRELATION_KEY = Symbol.for('@nl-framework/audit/correlation-id');
export const AUDIT_CORRELATION_CONTEXT_FIELD = 'auditCorrelationId';

export const DEFAULT_QUERY_LIMIT = 50;
export const MAX_QUERY_LIMIT = 500;
export const DEFAULT_COLLECTION = 'audit_events';
export const DEFAULT_HTTP_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
export const MAX_REASON_LENGTH = 400;
