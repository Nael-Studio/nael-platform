import { getMetadata, setMetadata } from '../utils/metadata';
import { normalizeCorsOptions, type CorsOptions } from '../middleware/cors';

/**
 * One entry of a per-route CORS policy list: a CORS policy, or `'global'` to
 * stand for the application's `http.cors` policy.
 */
export type RouteCorsPolicy = CorsOptions | 'global';

/**
 * Argument to `@Cors()`: a single policy, an ordered list (the first policy
 * that allows the request's `Origin` wins), or `false` to send no CORS headers
 * at all for the route.
 */
export type RouteCorsOption = CorsOptions | RouteCorsPolicy[] | false;

/** Per-route behaviour set by decorators or `registerRoute(..., options)`. */
export interface HttpRouteOptions {
  /**
   * Idle timeout in seconds for the connection while this route is served
   * (`server.timeout(request, seconds)`); `0` disables it. Needs the Bun
   * server, which `listen()` passes to `handle()`.
   */
  idleTimeout?: number;
  /**
   * Do not read or parse the body before the handler runs. The handler reads
   * it with `@RawBody()` (limit enforced) or from `@Req()`.
   */
  rawBody?: boolean;
  /** Max request body bytes for this route; overrides `http.bodyLimit` and `http.multipartBodyLimit`. */
  bodyLimit?: number;
  /** CORS policy for this route, replacing `http.cors`. */
  cors?: RouteCorsOption;
}

const ROUTE_OPTIONS_METADATA_KEY = Symbol.for('nl:http:route:options');

type Stage3Context = {
  kind: string;
  name?: string | symbol;
  static?: boolean;
  addInitializer?(initializer: (this: unknown) => void): void;
};

const isStage3Context = (value: unknown): value is Stage3Context =>
  typeof value === 'object' && value !== null && 'kind' in value;

const mergeOptions = (
  target: object,
  propertyKey: string | symbol | undefined,
  partial: HttpRouteOptions,
): void => {
  const existing =
    (getMetadata(ROUTE_OPTIONS_METADATA_KEY, target, propertyKey) as HttpRouteOptions | undefined) ?? {};
  setMetadata(ROUTE_OPTIONS_METADATA_KEY, { ...existing, ...partial }, target, propertyKey);
};

/**
 * Build a decorator usable on a controller class or a handler method (legacy
 * and stage-3 decorators). Method options are stored on the class constructor
 * keyed by the method name; class options on the class itself.
 */
const createRouteOptionDecorator = (partial: HttpRouteOptions): ClassDecorator & MethodDecorator =>
  ((target: unknown, propertyKeyOrContext?: unknown, descriptor?: PropertyDescriptor) => {
    if (isStage3Context(propertyKeyOrContext)) {
      const context = propertyKeyOrContext;
      if (context.kind === 'class') {
        mergeOptions(target as object, undefined, partial);
        return target;
      }
      if (context.kind === 'method' && context.addInitializer && context.name !== undefined) {
        const name = context.name;
        context.addInitializer(function (this: unknown) {
          const owner = context.static
            ? (this as object)
            : ((Object.getPrototypeOf(this) as { constructor: object }).constructor);
          mergeOptions(owner, name, partial);
        });
      }
      return target;
    }

    if (propertyKeyOrContext === undefined) {
      mergeOptions(target as object, undefined, partial);
      return target;
    }
    const owner = (target as { constructor?: object }).constructor ?? (target as object);
    mergeOptions(owner, propertyKeyOrContext as string | symbol, partial);
    return descriptor;
  }) as ClassDecorator & MethodDecorator;

/**
 * Set the connection idle timeout (seconds) while the route is served; `0`
 * disables it so long-lived responses (SSE, long polls, slow uploads) are not
 * cut by Bun's default 10 s idle timeout. Class or method.
 *
 * ```ts
 * @Get('/jobs/:id/stream')
 * @IdleTimeout(0)
 * stream() { ... }
 * ```
 */
export const IdleTimeout = (seconds: number): ClassDecorator & MethodDecorator => {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`@IdleTimeout(): seconds must be a non-negative number, got ${seconds}`);
  }
  return createRouteOptionDecorator({ idleTimeout: seconds });
};

/**
 * Override the request body size limit (bytes) for a route or controller. It
 * replaces both `http.bodyLimit` and `http.multipartBodyLimit` for the route,
 * and applies to `@RawBody()` reads. `listen()` raises Bun's
 * `maxRequestBodySize` to the largest limit in use.
 */
export const BodyLimit = (bytes: number): ClassDecorator & MethodDecorator => {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`@BodyLimit(): bytes must be a non-negative number, got ${bytes}`);
  }
  return createRouteOptionDecorator({ bodyLimit: bytes });
};

/**
 * Replace the global `http.cors` policy for a controller or handler. The
 * global policy then adds no headers to these routes, and preflight `OPTIONS`
 * requests for them are answered from this policy.
 *
 * - `@Cors({ origin: [/\.example\.com$/, 'null'], credentials: false })`
 * - `@Cors([extensionPolicy, 'global'])` — first policy allowing the origin wins
 * - `@Cors(false)` — no CORS headers at all
 */
export const Cors = (policy: RouteCorsOption): ClassDecorator & MethodDecorator => {
  // Validate eagerly so a `*` + credentials mistake fails at import time.
  if (policy !== false) {
    for (const entry of Array.isArray(policy) ? policy : [policy]) {
      if (entry !== 'global') {
        normalizeCorsOptions(entry);
      }
    }
  }
  return createRouteOptionDecorator({ cors: policy });
};

/** Store route options for a class or handler directly (used by `registerRoute`). */
export const defineRouteOptions = (
  controller: object,
  handlerName: string | symbol | undefined,
  options: HttpRouteOptions,
): void => {
  mergeOptions(controller, handlerName, options);
};

/** Effective options for a handler: method options override class options. */
export const resolveRouteOptions = (
  controller: object,
  handlerName: string | symbol,
): HttpRouteOptions => {
  const classOptions =
    (getMetadata(ROUTE_OPTIONS_METADATA_KEY, controller) as HttpRouteOptions | undefined) ?? {};
  const methodOptions =
    (getMetadata(ROUTE_OPTIONS_METADATA_KEY, controller, handlerName) as HttpRouteOptions | undefined) ?? {};
  return { ...classOptions, ...methodOptions };
};
