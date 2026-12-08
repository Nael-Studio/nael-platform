import { getClientAddress, type HttpRouteRegistrationApi } from '@nl-framework/http';

/** Header the dashboard adds to state-changing calls; a cross-site form or no-cors fetch cannot. */
export const DEVTOOLS_ACTION_HEADER = 'x-nael-devtools';

export interface DevtoolsAccessOptions {
  /** Serve to non-loopback peers and any Host. Defaults to `false`. */
  allowRemote: boolean;
}

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export const isLoopbackAddress = (address: string | undefined): boolean =>
  address !== undefined && (LOOPBACK_ADDRESSES.has(address) || address.startsWith('127.'));

/** Hostname part of a `Host` header, without port or IPv6 brackets. */
const hostnameOf = (host: string): string => {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    return trimmed.slice(1, trimmed.indexOf(']'));
  }
  return trimmed.split(':')[0] ?? '';
};

export const isLocalHostHeader = (host: string | null): boolean => {
  if (!host) {
    return false;
  }
  const hostname = hostnameOf(host);
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname)
  );
};

const forbidden = (message: string): Response =>
  new Response(JSON.stringify({ message }), {
    status: 403,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Decide whether a request may reach a devtools route. Returns a 403 response
 * to send, or `null` to continue.
 *
 * - By default only loopback peers addressed by a local `Host` (`localhost`,
 *   `127.0.0.1`, `[::1]`, `*.localhost`) are served. The peer check keeps the
 *   dashboard off the network even though the server binds `0.0.0.0`; the Host
 *   check stops DNS rebinding and remote users arriving through a local proxy.
 * - A cross-origin `Origin` is always refused, and state-changing requests
 *   must carry the {@link DEVTOOLS_ACTION_HEADER} header, so a page on another
 *   site cannot trigger jobs or clear caches through the developer's browser.
 */
export const checkDevtoolsAccess = (
  request: Request,
  options: DevtoolsAccessOptions,
): Response | null => {
  const host = request.headers.get('host');

  if (!options.allowRemote) {
    if (!isLoopbackAddress(getClientAddress(request))) {
      return forbidden('Devtools is only served to loopback clients (set allowRemote to change this).');
    }
    if (!isLocalHostHeader(host)) {
      return forbidden('Devtools is only served on a local Host (set allowRemote to change this).');
    }
  }

  const origin = request.headers.get('origin');
  if (origin !== null) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = null;
    }
    if (!originHost || !host || originHost !== host.toLowerCase()) {
      return forbidden('Cross-origin devtools requests are not allowed.');
    }
  }

  if (!SAFE_METHODS.has(request.method.toUpperCase()) && request.headers.get(DEVTOOLS_ACTION_HEADER) === null) {
    return forbidden(`Missing ${DEVTOOLS_ACTION_HEADER} header.`);
  }

  return null;
};

/** Wrap a route registration API so every route it registers runs {@link checkDevtoolsAccess} first. */
export const withDevtoolsAccess = (
  api: HttpRouteRegistrationApi,
  options: DevtoolsAccessOptions,
): HttpRouteRegistrationApi => ({
  get logger() {
    return api.logger;
  },
  resolve: (token) => api.resolve(token),
  registerRoute: (method, path, handler, routeOptions) =>
    api.registerRoute(
      method,
      path,
      (context) => checkDevtoolsAccess(context.request, options) ?? handler(context),
      routeOptions,
    ),
});

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Wrap a route registration API so that, in read-only mode, state-changing
 * routes are never registered (they 404 instead of advertising themselves with
 * a 403). The single enforcement point for `readOnly`.
 */
export const withReadOnly = (
  api: HttpRouteRegistrationApi,
  readOnly: boolean,
): HttpRouteRegistrationApi => {
  if (!readOnly) {
    return api;
  }
  return {
    get logger() {
      return api.logger;
    },
    resolve: (token) => api.resolve(token),
    registerRoute: (method, path, handler, routeOptions) => {
      if (!READ_METHODS.has(String(method).toUpperCase())) {
        return;
      }
      api.registerRoute(method, path, handler, routeOptions);
    },
  };
};
