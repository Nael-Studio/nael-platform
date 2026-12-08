import type { ConnectionOptions } from '@temporalio/client';
import {
  DEFAULT_TEMPORAL_ADDRESS,
  DEFAULT_TEMPORAL_NAMESPACE,
  TEMPORAL_ENV,
} from './constants';

/** Connection settings shared by the client module, the worker and the schedule manager. */
export interface TemporalConnectionOptions {
  /** `host:port` of the Temporal frontend. Default: `TEMPORAL_ADDRESS` env, then `localhost:7233`. */
  address?: string;
  /** Namespace. Default: `TEMPORAL_NAMESPACE` env, then `default`. */
  namespace?: string;
  /**
   * TLS settings — `true` for server-auth TLS with system roots, or a full
   * `TLSConfig` (mTLS client cert/key, custom CA, SNI override). Defaults to
   * `true` when an `apiKey` is set (Temporal Cloud), otherwise plaintext.
   */
  tls?: ConnectionOptions['tls'];
  /** API key (Temporal Cloud). Default: `TEMPORAL_API_KEY` env when set. */
  apiKey?: string;
  /** Extra gRPC metadata sent with every call. */
  metadata?: Record<string, string>;
  /** Initial connect timeout (e.g. `"10s"`). SDK default applies when omitted. */
  connectTimeout?: ConnectionOptions['connectTimeout'];
}

export interface ResolvedConnectionOptions {
  address: string;
  namespace: string;
  /** Options ready to pass to `Connection.connect` / `NativeConnection.connect`. */
  connection: ConnectionOptions;
}

const env = (name: string): string | undefined => {
  const value = typeof process !== 'undefined' ? process.env[name] : undefined;
  return value && value.trim() ? value.trim() : undefined;
};

/**
 * Fill in defaults (explicit option, then env var, then local dev default) and
 * shape the result for the SDK's `connect()` calls.
 */
export const resolveConnectionOptions = (
  options: TemporalConnectionOptions = {},
): ResolvedConnectionOptions => {
  const address = options.address ?? env(TEMPORAL_ENV.address) ?? DEFAULT_TEMPORAL_ADDRESS;
  const namespace = options.namespace ?? env(TEMPORAL_ENV.namespace) ?? DEFAULT_TEMPORAL_NAMESPACE;
  const apiKey = options.apiKey ?? env(TEMPORAL_ENV.apiKey);
  const tls = options.tls ?? (apiKey ? true : undefined);

  const connection: ConnectionOptions = { address };
  if (tls !== undefined) connection.tls = tls;
  if (apiKey) connection.apiKey = apiKey;
  if (options.metadata) connection.metadata = options.metadata;
  if (options.connectTimeout !== undefined) connection.connectTimeout = options.connectTimeout;

  return { address, namespace, connection };
};
