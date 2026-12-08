import type {
  ClassType,
  ApplicationOptions,
  Token,
  ApplicationContext,
  BootstrapHooks,
  Container,
} from '@nl-framework/core';
import { Application } from '@nl-framework/core';
import { Logger, LoggerFactory } from '@nl-framework/logger';
import { ApolloServer, HeaderMap } from '@apollo/server';
import type { HTTPGraphQLRequest, HTTPGraphQLResponse } from '@apollo/server';
import type { GraphQLFormattedError, GraphQLSchema, ValidationRule } from 'graphql';
import type { ApolloServerOptions } from '@apollo/server';
import {
  buildQueryLimitRules,
  buildTransportValidationRules,
  type GraphqlQueryLimitOptions,
} from './security/validation-rules';
import { buildSubgraphSchema, type GraphQLResolverMap } from '@apollo/subgraph';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RequestContext } from '@nl-framework/http';
import { GraphqlSchemaBuilder, type GraphqlBuildOptions } from './schema-builder';
import { GRAPHQL_CONTAINER_RESOLVER, GRAPHQL_PUBSUB } from './constants';
import type { WebSocketHandler } from 'bun';
import { InMemoryPubSub, type PubSub } from './subscriptions/pubsub';
import {
  createGraphqlWsHandlers,
  type GraphqlWsAllowedOrigins,
  type GraphqlWsData,
  type GraphqlWsOperations,
} from './subscriptions/ws-transport';
// Ensure built-in scalars (e.g., JSON) are registered even when this module is deep-imported.
import './scalars';

/** What `onConnect` receives when a subscription socket sends `connection_init`. */
export interface GraphqlSubscriptionConnectContext {
  connectionParams?: Record<string, unknown>;
  /** The HTTP upgrade request (headers, cookies, URL). */
  request: Request;
  /**
   * Resolve a provider from the application container, e.g. an auth service
   * used to look up the session from the upgrade's cookies. Lets `onConnect` be
   * written in factory options, before the container exists.
   */
  resolve: <T>(token: Token<T>) => Promise<T>;
}

/**
 * Runs on `connection_init`. Return `false` to reject the socket, or an object
 * merged into the connection context (and so into every operation's context).
 */
export type GraphqlSubscriptionOnConnect = (
  ctx: GraphqlSubscriptionConnectContext,
) => boolean | Record<string, unknown> | Promise<boolean | Record<string, unknown>>;

/** The part of Bun's `Server` that upgrading a socket needs. */
export interface GraphqlWsUpgradeServer {
  upgrade(request: Request, options: { data: GraphqlWsData }): boolean;
}

/** Bun WebSocket handlers for the subscription socket, for a caller-owned server. */
export interface GraphqlSubscriptionWsHandlers {
  /** Install on the Bun server (`Bun.serve({ websocket })` / `server.reload({ websocket })`). */
  websocket: WebSocketHandler<GraphqlWsData>;
  /** The `data` to pass to `server.upgrade`. */
  upgradeData: (request: Request) => GraphqlWsData;
  /** True when the request's `Origin` may open a socket. */
  isOriginAllowed: (request: Request) => boolean;
  /** The WebSocket path (normalised, no trailing slash). */
  path: string;
  /** True for a WebSocket upgrade request to {@link path}. */
  isUpgradeRequest: (request: Request) => boolean;
  /**
   * Upgrade a GraphQL WebSocket request on `server`. Call it first in a Bun
   * `fetch` handler and return its result when it is not `null`:
   *
   * - `null`: not a WebSocket upgrade to the GraphQL path; handle the request normally.
   * - `undefined`: the socket was upgraded (Bun expects `fetch` to return nothing).
   * - a `Response`: refused (403 for a disallowed `Origin`, 400 if Bun could not upgrade).
   */
  handleUpgrade: (request: Request, server: GraphqlWsUpgradeServer) => Response | undefined | null;
}

export interface GraphqlSubscriptionsOptions {
  /** WebSocket upgrade path. Defaults to the GraphQL HTTP path. */
  path?: string;
  /**
   * Browser origins allowed to open a subscription socket, as exact origins
   * (`https://app.example.com`) or a predicate. Defaults to same-origin only:
   * a handshake whose `Origin` does not match its `Host` is refused, which
   * blocks cross-site WebSocket hijacking with the victim's cookies. Clients
   * that send no `Origin` (non-browser) are not affected.
   */
  allowedOrigins?: GraphqlWsAllowedOrigins;
  /**
   * Which operations the socket runs. Defaults to `'subscription-only'`: a query
   * or mutation sent over the socket gets a per-operation `error` message and
   * is never executed. Set `'all'` to run any operation over the socket.
   */
  operations?: GraphqlWsOperations;
  /**
   * Runs on `connection_init`. Return `false` to reject the socket, or an object
   * merged into the connection context (do Better Auth session lookup here, via
   * `ctx.resolve(BetterAuthService)`). Can also be set after the container is
   * built with {@link GraphqlApplication.setSubscriptionOnConnect}.
   */
  onConnect?: GraphqlSubscriptionOnConnect;
}

export interface GraphqlServerOptions {
  host?: string;
  port?: number;
  path?: string;
  federation?: GraphqlBuildOptions['federation'];
  context?: GraphqlContextFactory;
  /**
   * Pub/sub backing `@Subscription()`. Falls back to the `GRAPHQL_PUBSUB`
   * provider, then in-memory. When the application is bootstrapped by the
   * framework (`createGraphqlApplication`, `NaelFactory.create`) and no
   * `GRAPHQL_PUBSUB` provider is declared, this instance (or, with
   * subscriptions enabled, a new `InMemoryPubSub`) is registered under
   * `GRAPHQL_PUBSUB` so services can inject it to publish.
   */
  pubsub?: PubSub;
  /**
   * Enable `graphql-ws` subscriptions (`true` or config). Served by `listen()`
   * in standalone mode and on the shared HTTP server by `NaelFactory` in
   * platform mode.
   */
  subscriptions?: boolean | GraphqlSubscriptionsOptions;
  /**
   * Allow schema introspection over HTTP and WebSocket. Defaults to
   * `process.env.NODE_ENV !== 'production'`. Bun does not set `NODE_ENV`, so
   * set it (or this option) explicitly in production.
   */
  introspection?: boolean;
  /** Max selection depth per operation (HTTP and WebSocket). Defaults to 15; `false` disables. */
  maxDepth?: number | false;
  /** Max aliased fields per document (HTTP and WebSocket). Defaults to 30; `false` disables. */
  maxAliases?: number | false;
  /** Extra validation rules, applied over HTTP and WebSocket. */
  validationRules?: ValidationRule[];
  /** Apollo `formatError`: rewrite or mask errors before they reach clients. */
  formatError?: ApolloServerOptions<GraphqlContext>['formatError'];
  /**
   * Include stack traces in error responses. Defaults to
   * `process.env.NODE_ENV !== 'production'` (Apollo's default).
   */
  includeStacktraceInErrorResponses?: boolean;
}

export interface GraphqlApplicationOptions extends ApplicationOptions, GraphqlServerOptions { }

export interface GraphqlListenResult {
  url: string;
}

export interface GraphqlContextBase {
  req: IncomingMessage;
  res: ServerResponse<IncomingMessage>;
}

export type GraphqlContext = GraphqlContextBase & Record<string, unknown>;

export type GraphqlContextFactory = (
  params: GraphqlContextBase,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface GraphqlExecuteParams {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
  /** Extra values merged onto the GraphQL context (after any configured context factory). */
  contextValue?: Record<string, unknown>;
  /** Header map exposed to the node-like request stub for context factories. */
  headers?: Record<string, string | string[]>;
}

export interface GraphqlExecuteResult<TData = Record<string, unknown>> {
  data: TData | null;
  errors?: GraphQLFormattedError[];
  extensions?: Record<string, unknown>;
}

export class GraphqlApplication {
  private apolloServer?: ApolloServer<GraphqlContext>;
  private apolloServerStarted = false;
  private startPromise?: Promise<void>;
  private logger: Logger;
  private readonly unsubscribeModuleListener: () => void;
  private pubsub?: PubSub;
  private executableSchema?: GraphQLSchema;
  private wsServer?: ReturnType<typeof Bun.serve>;
  private subscriptionOnConnect?: GraphqlSubscriptionOnConnect;

  constructor(
    private readonly context: ApplicationContext,
    private readonly options: GraphqlServerOptions,
    private readonly ownsContext: boolean,
  ) {
    const baseLogger = this.context.getLogger().child('GraphqlApplication');
    this.logger = baseLogger;
    void this.context
      .get<LoggerFactory>(LoggerFactory)
      .then((factory) => {
        this.logger = factory.create({ context: 'GraphqlApplication' });
      })
      .catch(() => {
        /* noop */
      });

    const resolverCount = this.context.getResolvers().length;
    this.logger.info(`GraphQL module loaded (resolvers=${resolverCount})`);

    this.unsubscribeModuleListener = this.context.addModuleLoadListener(async ({ module }) => {
      await this.invalidateSchema(module.name ?? 'AnonymousModule');
    });
  }

  async createHttpHandler(path = this.options.path ?? '/graphql'): Promise<(ctx: RequestContext) => Promise<Response>> {
    const normalizedPath = this.normalizePath(path);

    return async (ctx: RequestContext): Promise<Response> => {
      const server = await this.ensureApolloServer({ start: true });
      const requestUrl = new URL(ctx.request.url);
      if (requestUrl.pathname !== normalizedPath) {
        return new Response('Not Found', { status: 404 });
      }

      const httpRequest = await this.createHttpGraphqlRequest(ctx, requestUrl);
      const nodeLikeRequest = this.createNodeIncomingRequest(ctx, requestUrl);
      const responseStub = this.createServerResponseStub();
      const baseContext: GraphqlContext = {
        req: nodeLikeRequest,
        res: responseStub,
        request: ctx.request,
      };

      if (this.options.context) {
        const extra = await this.options.context({ req: nodeLikeRequest, res: baseContext.res });
        if (extra && typeof extra === 'object') {
          Object.assign(baseContext, extra);
        }
      }

      Reflect.set(baseContext as object, GRAPHQL_CONTAINER_RESOLVER, ctx.container.resolve);

      const response = await server.executeHTTPGraphQLRequest({
        httpGraphQLRequest: httpRequest,
        context: async () => baseContext,
      });

      return this.toResponse(response);
    };
  }

  /**
   * Execute a GraphQL operation in-process via Apollo's `executeOperation`, with
   * no HTTP server or port. The framework's scoped container resolver is attached
   * to the context so guards, interceptors, and field resolvers run exactly as
   * they would over HTTP. Intended for `@nl-framework/testing`.
   */
  async execute<TData = Record<string, unknown>>(
    params: GraphqlExecuteParams,
  ): Promise<GraphqlExecuteResult<TData>> {
    const server = await this.ensureApolloServer({ start: true });

    const nodeLikeRequest = {
      headers: params.headers ?? {},
      method: 'POST',
      url: this.normalizePath(this.options.path ?? '/graphql'),
    } as unknown as IncomingMessage;

    const baseContext: GraphqlContext = {
      req: nodeLikeRequest,
      res: this.createServerResponseStub(),
    };

    if (this.options.context) {
      const extra = await this.options.context({ req: nodeLikeRequest, res: baseContext.res });
      if (extra && typeof extra === 'object') {
        Object.assign(baseContext, extra);
      }
    }

    if (params.contextValue && typeof params.contextValue === 'object') {
      Object.assign(baseContext, params.contextValue);
    }

    Reflect.set(baseContext as object, GRAPHQL_CONTAINER_RESOLVER, <T>(token: Token<T>) =>
      this.context.get(token),
    );

    const response = await server.executeOperation(
      {
        query: params.query,
        variables: params.variables,
        operationName: params.operationName,
      },
      { contextValue: baseContext },
    );

    if (response.body.kind === 'single') {
      const result = response.body.singleResult;
      return {
        data: (result.data ?? null) as TData | null,
        errors: result.errors ? [...result.errors] : undefined,
        extensions: result.extensions,
      };
    }

    // Incremental delivery (@defer/@stream) collapses to its initial payload here.
    const initial = response.body.initialResult;
    return {
      data: (initial.data ?? null) as TData | null,
      errors: initial.errors ? [...initial.errors] : undefined,
      extensions: initial.extensions,
    };
  }

  async get<T>(token: Token<T>): Promise<T> {
    return this.context.get(token);
  }

  getConfig<TConfig extends Record<string, unknown>>() {
    return this.context.getConfig<TConfig>();
  }

  /** Resolve the pub/sub: explicit option → `GRAPHQL_PUBSUB` provider → in-memory. */
  private async resolvePubSub(): Promise<PubSub> {
    if (this.pubsub) {
      return this.pubsub;
    }
    if (this.options.pubsub) {
      this.pubsub = this.options.pubsub;
      return this.pubsub;
    }
    try {
      const provided = await this.context.get<PubSub>(GRAPHQL_PUBSUB as unknown as Token<PubSub>);
      if (provided) {
        this.pubsub = provided;
        return provided;
      }
    } catch {
      // No provider registered — fall back to in-memory.
    }
    this.pubsub = new InMemoryPubSub();
    return this.pubsub;
  }

  private async buildRequestContext(request: Request): Promise<RequestContext> {
    let body: unknown;
    if (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH') {
      const contentType = request.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        body = await request.json().catch(() => ({}));
      } else {
        body = await request.text();
      }
    }
    return {
      request,
      params: {},
      query: new URL(request.url).searchParams,
      headers: request.headers,
      body,
      route: {
        controller: GraphqlApplication as unknown as ClassType,
        handlerName: 'graphql',
        definition: { method: 'POST', path: this.normalizePath(this.options.path ?? '/graphql'), handlerName: 'graphql' },
      },
      container: { resolve: <T>(token: Token<T>) => this.context.get(token) },
    } as unknown as RequestContext;
  }

  /**
   * Set (or clear) the subscription `onConnect` after the container is built,
   * e.g. once an auth service can be resolved. Takes precedence over
   * `subscriptions.onConnect` and applies to every socket that sends
   * `connection_init` afterwards, including on handlers that already exist.
   */
  setSubscriptionOnConnect(onConnect: GraphqlSubscriptionOnConnect | undefined): this {
    this.subscriptionOnConnect = onConnect;
    return this;
  }

  /** True when the `subscriptions` option enables the WebSocket transport. */
  isSubscriptionsEnabled(): boolean {
    return Boolean(this.options.subscriptions);
  }

  /**
   * Build Bun WebSocket handlers speaking `graphql-transport-ws` for this
   * schema, for callers that own the HTTP server. `NaelFactory` uses this to
   * serve subscriptions on the shared HTTP server; call it directly only when
   * you run your own `Bun.serve`.
   *
   * Returns `undefined` when subscriptions are not enabled (the `subscriptions`
   * option is falsy) or the schema has not built. In the server's `fetch`, call
   * `handleUpgrade(request, server)` first and return its result unless it is
   * `null`; install `websocket` on the server. The Origin check runs before the
   * upgrade (403) and again when the socket opens.
   *
   * `overrides.onConnect` wins over {@link setSubscriptionOnConnect} and the
   * configured `subscriptions.onConnect`.
   */
  async createSubscriptionWsHandlers(overrides?: {
    onConnect?: GraphqlSubscriptionOnConnect;
  }): Promise<GraphqlSubscriptionWsHandlers | undefined> {
    if (!this.options.subscriptions) {
      return undefined;
    }
    await this.ensureApolloServer({ start: true });
    return this.buildSubscriptionWsHandlers(overrides?.onConnect);
  }

  private subscriptionsConfig(): GraphqlSubscriptionsOptions {
    const subsConfig = this.options.subscriptions;
    return typeof subsConfig === 'object' && subsConfig ? subsConfig : {};
  }

  private subscriptionPath(): string {
    return this.normalizePath(this.subscriptionsConfig().path ?? this.options.path ?? '/graphql');
  }

  private buildSubscriptionWsHandlers(
    onConnectOverride?: GraphqlSubscriptionOnConnect,
  ): GraphqlSubscriptionWsHandlers | undefined {
    if (!this.options.subscriptions || !this.executableSchema) {
      return undefined;
    }
    const config = this.subscriptionsConfig();
    const path = this.subscriptionPath();
    const resolve = <T>(token: Token<T>) => this.context.get(token);

    const handlers = createGraphqlWsHandlers({
      schema: this.executableSchema,
      operations: config.operations ?? 'subscription-only',
      // Looked up per connection so `setSubscriptionOnConnect` also applies to
      // handlers built (and servers started) before it was called.
      onConnect: async ({ connectionParams, request }) => {
        const onConnect = onConnectOverride ?? this.subscriptionOnConnect ?? config.onConnect;
        if (!onConnect) {
          return true;
        }
        return onConnect({ connectionParams, request, resolve });
      },
      validationRules: buildTransportValidationRules(this.queryLimitOptions()),
      allowedOrigins: config.allowedOrigins,
      buildContext: async (connectionContext) => {
        const base = { ...connectionContext };
        Reflect.set(base, GRAPHQL_CONTAINER_RESOLVER, resolve);
        return base;
      },
    });

    const isUpgradeRequest = (request: Request): boolean =>
      (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket' &&
      this.normalizePath(new URL(request.url).pathname) === path;

    const handleUpgrade = (
      request: Request,
      server: GraphqlWsUpgradeServer,
    ): Response | undefined | null => {
      if (!isUpgradeRequest(request)) {
        return null;
      }
      if (!handlers.isOriginAllowed(request)) {
        return new Response('This origin is not allowed to open the GraphQL WebSocket.', {
          status: 403,
        });
      }
      // Bun auto-negotiates the WebSocket subprotocol from the request;
      // setting `Sec-WebSocket-Protocol` here would break that handshake.
      const upgraded = server.upgrade(request, { data: handlers.upgradeData(request) });
      return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
    };

    return {
      websocket: handlers.websocket,
      upgradeData: handlers.upgradeData,
      isOriginAllowed: handlers.isOriginAllowed,
      path,
      isUpgradeRequest,
      handleUpgrade,
    };
  }

  /**
   * Bind a Bun server that serves GraphQL over HTTP and, when `subscriptions`
   * is enabled, upgrades `graphql-transport-ws` WebSocket connections on the
   * same port. Returns the public URL.
   */
  async listen(port = this.options.port ?? 4000): Promise<GraphqlListenResult> {
    await this.ensureApolloServer({ start: true });
    const httpHandler = await this.createHttpHandler();

    const subsEnabled = Boolean(this.options.subscriptions);
    const subsPath = this.subscriptionPath();
    const ws = this.buildSubscriptionWsHandlers();

    const host = this.options.host ?? '0.0.0.0';
    const self = this;

    const websocket: WebSocketHandler<GraphqlWsData> = ws?.websocket ?? {
      open(socket) {
        socket.close(1011, 'GraphQL subscriptions are not enabled');
      },
      message() {},
      close() {},
    };

    this.wsServer = Bun.serve<GraphqlWsData, never>({
      port,
      hostname: host,
      async fetch(request, server) {
        if (ws) {
          const upgrade = ws.handleUpgrade(request, server as unknown as GraphqlWsUpgradeServer);
          if (upgrade !== null) {
            return upgrade;
          }
        }
        return httpHandler(await self.buildRequestContext(request));
      },
      websocket,
    });

    const accessibleHost = host === '0.0.0.0' ? 'localhost' : host;
    const url = `http://${accessibleHost}:${this.wsServer.port}${subsPath}`;
    this.logger.info(
      `GraphQL server listening at ${url}${subsEnabled ? ' (graphql-ws subscriptions enabled)' : ''}`,
    );
    return { url };
  }

  async close(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
    }

    if (this.wsServer) {
      // Graceful shutdown: close all sockets with 1001 (going away).
      this.wsServer.stop();
      this.wsServer = undefined;
    }

    if (this.apolloServer) {
      await this.apolloServer.stop();
    }

    if (this.pubsub?.close) {
      await this.pubsub.close().catch(() => undefined);
    }

    this.logger.info('GraphQL server stopped');
    this.unsubscribeModuleListener?.();

    if (this.ownsContext) {
      await this.context.close();
    }

    this.apolloServerStarted = false;
    this.apolloServer = undefined;
    this.executableSchema = undefined;
    this.startPromise = undefined;
  }

  /** Introspection and query limits shared by the HTTP and WebSocket transports. */
  private queryLimitOptions(): GraphqlQueryLimitOptions {
    return {
      introspection: this.options.introspection ?? process.env.NODE_ENV !== 'production',
      maxDepth: this.options.maxDepth,
      maxAliases: this.options.maxAliases,
      validationRules: this.options.validationRules,
    };
  }

  private async ensureApolloServer({ start }: { start: boolean }): Promise<ApolloServer<GraphqlContext>> {
    if (!this.apolloServer) {
      const builder = new GraphqlSchemaBuilder();
      const resolvers = this.context.getResolvers();
      const artifacts = builder.build(resolvers, {
        federation: this.options.federation,
        guards: {
          resolve: <T>(token: Token<T>) => this.context.get(token),
        },
        interceptors: {
          resolve: <T>(token: Token<T>) => this.context.get(token),
        },
        pubsub: await this.resolvePubSub(),
      });

      // The executable schema (used by the graphql-ws subscription transport) is
      // always built from the subgraph builder so `subscribe` resolvers are wired.
      // The array form is the one @apollo/subgraph >= 2.17 still accepts.
      this.executableSchema = buildSubgraphSchema([
        {
          typeDefs: artifacts.document,
          resolvers: artifacts.resolvers as GraphQLResolverMap<unknown>,
        },
      ]);

      const limits = this.queryLimitOptions();
      const serverOptions = {
        introspection: limits.introspection,
        validationRules: buildQueryLimitRules(limits),
        formatError: this.options.formatError,
        includeStacktraceInErrorResponses: this.options.includeStacktraceInErrorResponses,
      };
      this.apolloServer = this.options.federation?.enabled
        ? new ApolloServer<GraphqlContext>({
          schema: this.executableSchema,
          ...serverOptions,
        })
        : new ApolloServer<GraphqlContext>({
          typeDefs: artifacts.document,
          resolvers: artifacts.resolvers,
          ...serverOptions,
        });
    }

    if (start && !this.apolloServerStarted) {
      if (!this.startPromise) {
        this.startPromise = this.apolloServer.start().then(() => {
          this.apolloServerStarted = true;
          this.startPromise = undefined;
        });
      }
      await this.startPromise;
    }

    return this.apolloServer;
  }

  private async invalidateSchema(moduleName: string): Promise<void> {
    if (!this.apolloServer) {
      return;
    }

    if (this.startPromise) {
      await this.startPromise;
    }

    if (this.apolloServerStarted) {
      await this.apolloServer.stop();
    }

    this.apolloServer = undefined;
    this.apolloServerStarted = false;
    this.startPromise = undefined;
    this.logger.info('GraphQL schema invalidated after module load', { module: moduleName });
  }

  private normalizePath(path: string): string {
    if (!path.startsWith('/')) {
      path = `/${path}`;
    }
    if (path.length > 1 && path.endsWith('/')) {
      return path.slice(0, -1);
    }
    return path;
  }

  private async createHttpGraphqlRequest(ctx: RequestContext, url: URL): Promise<HTTPGraphQLRequest> {
    const headers = new HeaderMap();
    ctx.request.headers.forEach((value, key) => {
      headers.set(key, value);
    });

    const body = await this.resolveRequestBody(ctx.body);

    return {
      method: ctx.request.method,
      headers,
      search: url.search,
      body,
    } satisfies HTTPGraphQLRequest;
  }

  private async resolveRequestBody(body: unknown): Promise<unknown> {
    if (body instanceof Promise) {
      return body.then((value) => this.normalizeRequestBody(value));
    }
    return this.normalizeRequestBody(body);
  }

  private normalizeRequestBody(body: unknown): unknown {
    if (body instanceof ArrayBuffer) {
      return new TextDecoder().decode(body);
    }
    return body ?? null;
  }

  private createNodeIncomingRequest(ctx: RequestContext, url: URL): IncomingMessage {
    const headers: Record<string, string | string[]> = {};
    ctx.request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const requestLike = {
      headers,
      method: ctx.request.method,
      url: `${url.pathname}${url.search}`,
    } as unknown as IncomingMessage;

    return requestLike;
  }

  private createServerResponseStub(): ServerResponse<IncomingMessage> {
    const headerStore = new Map<string, string>();

    const stub: Partial<ServerResponse<IncomingMessage>> & {
      statusCode: number;
      statusMessage: string;
    } = Object.assign(Object.create(null), {
      statusCode: 200,
      statusMessage: 'OK',
      setHeader(name: string, value: number | string | readonly string[]) {
        headerStore.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
        return stub;
      },
      getHeader(name: string) {
        return headerStore.get(name.toLowerCase()) ?? undefined;
      },
      getHeaders() {
        return Object.fromEntries(headerStore.entries());
      },
      hasHeader(name: string) {
        return headerStore.has(name.toLowerCase());
      },
      removeHeader(name: string) {
        headerStore.delete(name.toLowerCase());
      },
      writeHead(statusCode: number, arg?: unknown) {
        stub.statusCode = statusCode;
        if (typeof arg === 'string') {
          stub.statusMessage = arg;
        }
        return stub;
      },
      end() {
        return stub;
      },
      write() {
        return true;
      },
    });

    return stub as ServerResponse<IncomingMessage>;
  }

  private toResponse(httpResponse: HTTPGraphQLResponse): Response {
    const headers = new Headers();
    httpResponse.headers.forEach((value, key) => {
      headers.set(key, value);
    });

    const status = httpResponse.status ?? 200;

    if (httpResponse.body.kind === 'complete') {
      return new Response(httpResponse.body.string, {
        status,
        headers,
      });
    }

    const iterator = httpResponse.body.asyncIterator;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { value, done } = await iterator.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(value));
      },
      async cancel(reason) {
        if (iterator.return) {
          try {
            await iterator.return(reason);
          } catch {
            /* ignore */
          }
        }
      },
    });

    return new Response(stream, {
      status,
      headers,
    });
  }
}

export const createGraphqlApplication = async (
  rootModule: ClassType,
  options: GraphqlApplicationOptions = {},
): Promise<GraphqlApplication> => {
  const { config, logger, ...serverOptions } = options;
  const app = new Application();
  const context = await app.bootstrap(
    rootModule,
    { config, logger },
    createGraphqlBootstrapHooks(serverOptions),
  );
  return new GraphqlApplication(context, serverOptions, true);
};

export const createGraphqlApplicationFromContext = (
  context: ApplicationContext,
  options: GraphqlServerOptions = {},
): GraphqlApplication => new GraphqlApplication(context, options, false);

/**
 * Register the application's pub/sub under `GRAPHQL_PUBSUB` when the app did
 * not declare one, so services can inject the same instance `@Subscription()`
 * resolvers listen on. Registers `options.pubsub` when given, otherwise (only
 * when subscriptions are enabled) a new `InMemoryPubSub`. A `GRAPHQL_PUBSUB`
 * provider declared by a module always wins and is left alone.
 *
 * Must run before providers are instantiated (the `beforeHydrate` bootstrap
 * hook), because services that inject `GRAPHQL_PUBSUB` are built during
 * bootstrap. `createGraphqlApplication` and `NaelFactory.create` do this.
 */
export const registerDefaultGraphqlPubSub = (
  container: Container,
  options: Pick<GraphqlServerOptions, 'pubsub' | 'subscriptions'>,
): void => {
  const token = GRAPHQL_PUBSUB as unknown as Token<PubSub>;
  if (container.getProviderTokens().includes(token)) {
    return;
  }
  if (options.pubsub) {
    container.registerProvider({ provide: token, useValue: options.pubsub });
    return;
  }
  if (options.subscriptions) {
    container.registerProvider({ provide: token, useValue: new InMemoryPubSub() });
  }
};

/** Bootstrap hooks applying {@link registerDefaultGraphqlPubSub}, after any given `hooks`. */
export const createGraphqlBootstrapHooks = (
  options: Pick<GraphqlServerOptions, 'pubsub' | 'subscriptions'>,
  hooks: BootstrapHooks = {},
): BootstrapHooks => ({
  ...hooks,
  beforeHydrate: async (container) => {
    await hooks.beforeHydrate?.(container);
    registerDefaultGraphqlPubSub(container, options);
  },
});
