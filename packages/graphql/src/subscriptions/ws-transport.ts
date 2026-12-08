import type { WebSocketHandler, ServerWebSocket } from 'bun';
import type { ExecutionArgs, GraphQLSchema, ValidationRule } from 'graphql';
import { execute, subscribe, validate } from 'graphql';
import { makeServer, type ServerOptions, GRAPHQL_TRANSPORT_WS_PROTOCOL } from 'graphql-ws';

/** Per-connection state carried on Bun's `ServerWebSocket.data`. */
export interface GraphqlWsData {
  protocol: string;
  request: Request;
  onMessage?: (data: string) => Promise<void>;
  closed?: (code: number, reason: string) => void | Promise<void>;
}

/**
 * Browser origins allowed to open a subscription socket: an exact list of
 * origins (`https://app.example.com`) or a predicate.
 */
export type GraphqlWsAllowedOrigins = string[] | ((origin: string, request: Request) => boolean);

const normalizeOrigin = (value: string): string | null => {
  try {
    const url = new URL(value);
    return url.origin === 'null' ? null : url.origin.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Cross-site WebSocket hijacking guard. Browsers always send `Origin` on a
 * WebSocket handshake and attach the site's cookies, so a page on another site
 * could otherwise open an authenticated socket. Requests without `Origin` come
 * from non-browser clients and are allowed. With `Origin` present, the socket
 * is allowed when the origin is listed in `allowedOrigins` (or the predicate
 * returns true), or, when `allowedOrigins` is not set, when it matches the
 * request's own `Host`.
 */
export const isWebSocketOriginAllowed = (
  request: Request,
  allowedOrigins?: GraphqlWsAllowedOrigins,
): boolean => {
  const origin = request.headers.get('origin');
  if (origin === null) {
    return true;
  }
  if (typeof allowedOrigins === 'function') {
    return allowedOrigins(origin, request) === true;
  }
  const normalized = normalizeOrigin(origin);
  if (!normalized) {
    return false;
  }
  if (allowedOrigins) {
    return allowedOrigins.some((entry) => normalizeOrigin(entry) === normalized);
  }
  const host = request.headers.get('host');
  return host !== null && new URL(normalized).host === host.toLowerCase();
};

/** Close code sent when a socket's `Origin` is not allowed. */
export const GRAPHQL_WS_FORBIDDEN_ORIGIN_CODE = 4403;

export interface GraphqlWsHandlersOptions {
  schema: GraphQLSchema;
  /**
   * Origins allowed to open a socket. Defaults to same-origin only (the
   * `Origin` header must match the request's `Host`). See
   * {@link isWebSocketOriginAllowed}.
   */
  allowedOrigins?: GraphqlWsAllowedOrigins;
  /**
   * Complete validation rule set for operations on this socket. Defaults to
   * GraphQL's specified rules. The application passes the same depth, alias
   * and introspection rules it gives Apollo over HTTP.
   */
  validationRules?: readonly ValidationRule[];
  /**
   * Runs on `connection_init`. Return `false` to reject, or an object merged into
   * the connection context (surface Better Auth session lookup here for auth).
   */
  onConnect?: (ctx: {
    connectionParams?: Record<string, unknown>;
    request: Request;
  }) => boolean | Record<string, unknown> | Promise<boolean | Record<string, unknown>>;
  /** Build the per-operation GraphQL context. Receives the connection context. */
  buildContext?: (connectionContext: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

/**
 * Build Bun WebSocket handlers that speak the `graphql-transport-ws` protocol,
 * bridging Bun's socket lifecycle to graphql-ws's transport-agnostic server core.
 *
 * `upgradeData(request)` produces the `data` payload to pass to `server.upgrade`.
 */
export const createGraphqlWsHandlers = (
  options: GraphqlWsHandlersOptions,
): {
  websocket: WebSocketHandler<GraphqlWsData>;
  upgradeData: (request: Request) => GraphqlWsData;
  protocol: string;
  /** True when the request's `Origin` may open a socket; check before upgrading. */
  isOriginAllowed: (request: Request) => boolean;
} => {
  const isOriginAllowed = (request: Request): boolean =>
    isWebSocketOriginAllowed(request, options.allowedOrigins);

  const serverOptions: ServerOptions<Record<string, unknown>, { request: Request }> = {
    schema: options.schema,
    ...(options.validationRules
      ? {
          validate: (schema, document) => validate(schema, document, options.validationRules),
        }
      : {}),
    execute: (args: ExecutionArgs) => execute(args),
    subscribe: (args: ExecutionArgs) => subscribe(args),
    onConnect: async (ctx) => {
      if (!options.onConnect) {
        return true;
      }
      const request = ctx.extra.request;
      const result = await options.onConnect({
        connectionParams: ctx.connectionParams as Record<string, unknown> | undefined,
        request,
      });
      if (result === false) {
        return false;
      }
      if (result && typeof result === 'object') {
        Object.assign(ctx.extra as Record<string, unknown>, result);
      }
      return true;
    },
    context: async (ctx) => {
      const connectionContext = ctx.extra as unknown as Record<string, unknown>;
      if (options.buildContext) {
        return options.buildContext(connectionContext);
      }
      return connectionContext;
    },
  };

  const gqlServer = makeServer(serverOptions);

  const websocket: WebSocketHandler<GraphqlWsData> = {
    open(ws: ServerWebSocket<GraphqlWsData>) {
      // Enforced here too so callers that upgrade without checking first are
      // still covered: the socket closes before any GraphQL message is read.
      if (!isOriginAllowed(ws.data.request)) {
        ws.close(GRAPHQL_WS_FORBIDDEN_ORIGIN_CODE, 'Forbidden origin');
        return;
      }
      const closed = gqlServer.opened(
        {
          protocol: ws.data.protocol,
          send: (data) => {
            ws.send(data);
          },
          close: (code, reason) => {
            ws.close(code, reason);
          },
          onMessage: (cb) => {
            ws.data.onMessage = cb;
          },
        },
        { request: ws.data.request },
      );
      ws.data.closed = closed;
    },
    async message(ws: ServerWebSocket<GraphqlWsData>, message) {
      const text = typeof message === 'string' ? message : message.toString();
      await ws.data.onMessage?.(text);
    },
    close(ws: ServerWebSocket<GraphqlWsData>, code, reason) {
      void ws.data.closed?.(code ?? 1000, reason ?? '');
    },
  };

  return {
    websocket,
    protocol: GRAPHQL_TRANSPORT_WS_PROTOCOL,
    isOriginAllowed,
    upgradeData: (request: Request): GraphqlWsData => ({
      protocol: request.headers.get('sec-websocket-protocol') ?? GRAPHQL_TRANSPORT_WS_PROTOCOL,
      request,
    }),
  };
};
