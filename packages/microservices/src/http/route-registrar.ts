import { timingSafeEqual } from 'node:crypto';
import type { ClassType } from '@nl-framework/core';
import type { Logger } from '@nl-framework/logger';
import type { HttpRouteRegistrar, HttpRouteRegistrationApi } from '@nl-framework/http';
import {
  MessageDispatcher,
  isMicroserviceDropStatus,
} from '../dispatcher/message-dispatcher';
import type { RequestContextLike } from './request';
import { extractMetadata, unwrapEventPayload } from './request';
import { buildDaprSubscriptions, patternToRoute } from '../routing';

export interface MicroserviceRouteRegistrarOptions {
  /** Controllers whose `@MessagePattern`/`@EventPattern` handlers to expose. */
  controllers: ClassType[];
  /** Pub/sub component name advertised in the subscription document. */
  pubsubName: string;
  logger?: Logger;
  /**
   * Shared secret the Dapr sidecar sends in the `dapr-api-token` header on every
   * call to the app (Dapr's `APP_API_TOKEN`). Defaults to `process.env.APP_API_TOKEN`.
   * Requests without the matching token are rejected with 401.
   */
  appApiToken?: string;
  /**
   * Serve the routes without checking `dapr-api-token`. Only for local
   * development: anyone who can reach the HTTP port can then publish events and
   * invoke handlers. Registration fails when neither this nor a token is set.
   */
  allowUnauthenticated?: boolean;
}

export const DAPR_API_TOKEN_HEADER = 'dapr-api-token';

/**
 * Constant-time comparison of the provided token against the expected bytes.
 * Only the length check can short-circuit, which reveals the token's length
 * at most, never its content.
 */
const tokensMatch = (provided: string | null, expected: Buffer): boolean => {
  if (provided === null) {
    return false;
  }
  const candidate = Buffer.from(provided, 'utf8');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
};

const unauthorized = (): Response =>
  new Response(JSON.stringify({ message: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });

/**
 * Builds an {@link HttpRouteRegistrar} that wires a microservice's handlers into
 * the HTTP server so a Dapr sidecar can drive them:
 * - `GET /dapr/subscribe` advertises one subscription per `@EventPattern`.
 * - `POST /_nl/msg/{pattern}` invokes each handler; message patterns return their
 *   result, event patterns return a Dapr `SUCCESS`/`DROP`/`RETRY` status.
 *
 * Every route requires the sidecar's `dapr-api-token` (see `appApiToken`), so
 * only the sidecar can drive the handlers even though they share the app port.
 */
export const createMicroserviceRouteRegistrar = (
  options: MicroserviceRouteRegistrarOptions,
): HttpRouteRegistrar => {
  return async (api: HttpRouteRegistrationApi) => {
    const token = options.appApiToken ?? process.env.APP_API_TOKEN;
    if (!token && !options.allowUnauthenticated) {
      throw new Error(
        'Microservice routes need an app API token so only the Dapr sidecar can call them. ' +
          'Set APP_API_TOKEN (for both the app and its sidecar) or pass `appApiToken`. ' +
          'For local development only, pass `allowUnauthenticated: true`.',
      );
    }
    const expected = token ? Buffer.from(token, 'utf8') : null;
    const isAuthorized = (request: Request): boolean =>
      expected === null || tokensMatch(request.headers.get(DAPR_API_TOKEN_HEADER), expected);

    const dispatcher = new MessageDispatcher({
      resolve: (token) => api.resolve(token),
      logger: options.logger ?? api.logger,
    });

    for (const Controller of options.controllers) {
      const instance = await api.resolve(Controller);
      dispatcher.registerController(instance as object);
    }

    const handlers = dispatcher.getHandlers();

    api.registerRoute('GET', '/dapr/subscribe', (context: RequestContextLike) => {
      if (!isAuthorized(context.request)) {
        return unauthorized();
      }
      return buildDaprSubscriptions(handlers, { pubsubName: options.pubsubName });
    });

    for (const handler of handlers) {
      const route = patternToRoute(handler.pattern);
      const { pattern, isEvent } = handler;

      api.registerRoute('POST', route, async (context: RequestContextLike) => {
        if (!isAuthorized(context.request)) {
          return unauthorized();
        }
        const metadata = extractMetadata(context.request.headers);
        const payload = isEvent ? unwrapEventPayload(context.body) : context.body;

        if (!isEvent) {
          // Request/response invocation: the result is the JSON body.
          return dispatcher.dispatch(pattern, payload, metadata);
        }

        // Pub/sub delivery: translate the outcome to Dapr's status contract so a
        // denied or failed event is dropped/retried rather than silently lost.
        try {
          const result = await dispatcher.dispatch(pattern, payload, metadata);
          if (isMicroserviceDropStatus(result)) {
            return result;
          }
          return { status: 'SUCCESS' };
        } catch (error) {
          options.logger?.error('Event handler failed; requesting retry', error, { pattern });
          return new Response(JSON.stringify({ status: 'RETRY' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      });
    }
  };
};
