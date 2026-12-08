/**
 * The dashboard's own calls (`/__nael/api/*`, the page itself) are not app
 * traffic: keep them out of the performance metrics and the request inspector.
 */
let basePath: string | undefined;

export const setDevtoolsBasePath = (path: string | undefined): void => {
  basePath = path;
};

const pathnameOf = (url: string): string => {
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return url;
  }
};

/** True when the request targets the devtools dashboard or its API. */
export const isDevtoolsRequest = (request: { url?: string } | undefined): boolean => {
  if (!basePath || !request?.url) return false;
  const path = pathnameOf(request.url);
  return path === basePath || path.startsWith(`${basePath}/`);
};

/** Same check from an interceptor's execution context (tolerates contexts without a request). */
export const isDevtoolsContext = (ctx: { getRequest?: () => { url?: string } | undefined }): boolean =>
  typeof ctx.getRequest === 'function' && isDevtoolsRequest(ctx.getRequest());
