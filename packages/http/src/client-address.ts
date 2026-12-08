/**
 * The peer address of the TCP connection a request arrived on, recorded by
 * `HttpApplication.listen()` from `server.requestIP(request)`. Unlike
 * `X-Forwarded-For` / `X-Real-IP`, the client cannot set it.
 */
const clientAddresses = new WeakMap<Request, string>();

export const setClientAddress = (request: Request, address: string): void => {
  clientAddresses.set(request, address);
};

/** Socket address of the request's peer, when the server recorded one. */
export const getClientAddress = (request: Request): string | undefined => clientAddresses.get(request);
