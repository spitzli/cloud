import { applyCustomHeaders } from "@/lib/server/custom-headers";
import { mcpProfile } from "@/lib/server/mcp-consent-policy";
import { activateDelegation, delegationBridge } from "@/lib/server/mcp-delegation-bridge";
import { createLogger } from "@/lib/server/logger";
import { readMcpForm } from "@/lib/server/mcp-form";
import { getServiceConfig } from "@/lib/server/service-url";

const logger = createLogger("mcp-token");

function responseHeaders(upstream?: Response) {
  const headers = new Headers({ "Cache-Control": "no-store", Pragma: "no-cache" });
  upstream?.headers.forEach((value, key) => {
    if (key === "content-type" || key === "www-authenticate" || key === "vary" || key.startsWith("access-control-")) {
      headers.set(key, value);
    }
  });
  return headers;
}

function failure(error: string, upstream?: Response, status = 400) {
  const headers = responseHeaders(upstream);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify({ error }), { status, headers });
}

function forward(request: Request, body?: URLSearchParams) {
  const { serviceConfig } = getServiceConfig(request.headers);
  const headers = new Headers({ Accept: "application/json" });
  for (const key of ["authorization", "origin", "access-control-request-method", "access-control-request-headers"]) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  if (serviceConfig.instanceHost) headers.set("x-zitadel-instance-host", serviceConfig.instanceHost);
  const publicIssuer = mcpProfile() ? delegationBridge().issuer : undefined;
  if (publicIssuer) {
    headers.set("x-zitadel-public-host", publicIssuer.host);
    headers.set("x-forwarded-proto", publicIssuer.protocol.slice(0, -1));
  } else if (serviceConfig.publicHost) {
    headers.set("x-zitadel-public-host", serviceConfig.publicHost);
  }
  applyCustomHeaders({ set: (key, value) => headers.set(key, value), remove: key => headers.delete(key) });
  return fetch(new URL("/oauth/v2/token", serviceConfig.baseUrl), {
    method: request.method, headers, body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8_000),
  });
}

export async function OPTIONS(request: Request) {
  try {
    const reply = await forward(request);
    return new Response(reply.body, { status: reply.status, headers: responseHeaders(reply) });
  } catch {
    return failure("temporarily_unavailable", undefined, 503);
  }
}

export async function POST(request: Request) {
  let reply: Response | undefined;
  try {
    const form = await readMcpForm(request, 65_536);
    if (!form) return failure("invalid_request");
    const profile = mcpProfile();
    const clientIds = form.getAll("client_id");
    const delegated = profile && clientIds.includes(profile.clientId);
    const codes = form.getAll("code");
    if (delegated && (clientIds.length !== 1 || request.headers.has("authorization")
        || codes.length !== 1 || !codes[0] || codes[0].length > 4096
        || form.getAll("grant_type").length !== 1 || form.get("grant_type") !== "authorization_code"
        || form.getAll("code_verifier").length !== 1 || form.getAll("redirect_uri").length !== 1)) {
      return failure("invalid_grant");
    }
    reply = await forward(request, form);
    if (!delegated || !reply.ok) {
      return new Response(reply.body, { status: reply.status, headers: responseHeaders(reply) });
    }
    const token = await reply.json() as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown };
    if (typeof token.access_token !== "string" || token.refresh_token !== undefined) return failure("invalid_grant", reply);
    const expiresIn = await activateDelegation(codes[0], token.access_token);
    const expires_in = typeof token.expires_in === "number" ? Math.min(token.expires_in, expiresIn) : expiresIn;
    return Response.json({ ...token, expires_in }, { headers: responseHeaders(reply) });
  } catch {
    logger.warn("MCP token bridge failed", { issuerStatus: reply?.status });
    return failure(reply?.ok ? "invalid_grant" : "temporarily_unavailable", reply, reply?.ok ? 400 : 503);
  }
}
