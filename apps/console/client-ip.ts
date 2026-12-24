import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import type { ConsoleConfig, Fetch } from "./auth.js";

const HEADER = "X-Real-IP";
const LOOPBACK = /^(?:::1|(?:::ffff:)?127(?:\.[0-9]{1,3}){3})$/;

/** The address Core should rate-limit: the TCP peer, or X-Real-IP from a trusted loopback proxy. */
export function clientIp(headers: Headers, peer: string | undefined, trustProxyIp: boolean): string | undefined {
  const forwarded = headers.get(HEADER)?.trim();
  if (trustProxyIp && peer && LOOPBACK.test(peer) && forwarded && isIP(forwarded)) return forwarded;
  return peer;
}

/** Forward each browser's address to Core, which otherwise counts all Console users as one client. */
export function clientIpForwarding(config: Pick<ConsoleConfig, "coreOrigin" | "trustProxyIp">, fetcher: Fetch) {
  const current = new AsyncLocalStorage<string | undefined>();
  const core = `${config.coreOrigin}/`;
  const forward: Fetch = (url, init) => {
    const address = current.getStore();
    // Never disclose the address to the identity provider or other origins.
    if (!address || !url.startsWith(core)) return fetcher(url, init);
    const headers = new Headers(init?.headers);
    headers.set(HEADER, address);
    return fetcher(url, { ...init, headers });
  };
  return {
    fetcher: forward,
    run: <T>(request: Request, peer: string | undefined, handle: () => T): T =>
      current.run(clientIp(request.headers, peer, config.trustProxyIp === true), handle),
  };
}
