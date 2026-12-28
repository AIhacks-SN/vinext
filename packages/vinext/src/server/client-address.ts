/**
 * Server-asserted client address for a Request.
 *
 * Request headers are client-controlled on hosts that do not overwrite them,
 * so `NextRequest.ip` must not read `CF-Connecting-IP`, `X-Real-IP` or
 * `X-Forwarded-For` on its own. Servers that know the connecting peer (the
 * Node production server) record it here, out of band from the headers.
 *
 * The map lives on `globalThis` so the server module and the separately
 * bundled `next/server` shim instances share one registry.
 */

const CLIENT_ADDRESS_MAP_KEY = Symbol.for("vinext.requestClientAddress");

function clientAddressMap(): WeakMap<Request, string> {
  const g = globalThis as unknown as Record<PropertyKey, WeakMap<Request, string> | undefined>;
  return (g[CLIENT_ADDRESS_MAP_KEY] ??= new WeakMap());
}

export function setRequestClientAddress(request: Request, address: string | undefined): Request {
  if (address) clientAddressMap().set(request, address);
  return request;
}

export function getRequestClientAddress(request: Request): string | undefined {
  return clientAddressMap().get(request);
}

/** Carry the recorded client address onto a rebuilt Request. */
export function copyRequestClientAddress(target: Request, source: Request): Request {
  return setRequestClientAddress(target, getRequestClientAddress(source));
}
