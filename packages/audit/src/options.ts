import { AuditActionCatalog } from './catalog';
import { DEFAULT_HTTP_METHODS } from './constants';
import type {
  AuditActor,
  AuditCaptureContext,
  AuditModuleOptions,
  AuditPayloadMode,
  AuditPrincipal,
  AuditRecordInput,
} from './interfaces';
import { resolveRedactionOptions, type ResolvedRedactionOptions } from './redaction';
import { defaultMapActor } from './capture/request-facts';

/** `AuditModuleOptions` with defaults applied, as injected under `AUDIT_OPTIONS`. */
export interface NormalizedAuditOptions {
  graphql: { enabled: boolean; mutations: boolean };
  http: { enabled: boolean; methods: Set<string>; includeCustomRoutes: boolean };
  catalog: AuditActionCatalog;
  defaultPayload: AuditPayloadMode;
  redaction: ResolvedRedactionOptions;
  trustProxy?: boolean | number;
  trustRequestId: boolean;
  retentionDays?: number;
  mapActor: (principal: AuditPrincipal) => Partial<AuditActor> | null;
  enrich?: (
    input: AuditRecordInput,
    ctx: AuditCaptureContext,
  ) => AuditRecordInput | false | void | Promise<AuditRecordInput | false | void>;
  awaitWrites: boolean;
}

export const normalizeAuditOptions = (options: AuditModuleOptions = {}): NormalizedAuditOptions => {
  const graphql = options.graphql;
  const http = options.http;
  const retentionDays = options.retention?.days;
  if (retentionDays !== undefined && (!Number.isFinite(retentionDays) || retentionDays <= 0)) {
    throw new Error('AuditModule: retention.days must be a positive number.');
  }

  return {
    graphql: {
      enabled: Boolean(graphql),
      mutations: typeof graphql === 'object' ? graphql.mutations !== false : true,
    },
    http: {
      enabled: Boolean(http),
      methods: new Set(
        (typeof http === 'object' && http.methods ? http.methods : DEFAULT_HTTP_METHODS).map((method) =>
          method.toUpperCase(),
        ),
      ),
      includeCustomRoutes: typeof http === 'object' ? Boolean(http.includeCustomRoutes) : false,
    },
    catalog: new AuditActionCatalog(options.catalog),
    defaultPayload: options.defaultPayload ?? 'full',
    redaction: resolveRedactionOptions(options.redaction),
    trustProxy: options.trustProxy,
    trustRequestId: options.trustRequestId ?? Boolean(options.trustProxy),
    retentionDays,
    mapActor: options.mapActor ?? defaultMapActor,
    enrich: options.enrich,
    awaitWrites: options.awaitWrites ?? true,
  };
};
