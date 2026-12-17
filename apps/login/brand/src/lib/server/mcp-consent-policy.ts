import "server-only";

import { createSignedProof, isSignedProofValid } from "@/lib/server/signed-proof";
import type { ServiceConfig } from "@/lib/server/zitadel";
import { AuthRequest, ErrorReason, Prompt } from "@zitadel/proto/zitadel/oidc/v2/authorization_pb";
import { createHash } from "node:crypto";

export type McpProfile = { clientId: string; audience: string; origin: string; clientName: string; storeUrlFile: string };
type ConsentSession = { sessionId: string; sessionToken: string };
export type ConsentPurpose = "view" | "allow" | "deny";
export const MCP_REQUEST_MAX_AGE_SECONDS = 900;

function isLoopback(url: URL) {
  return ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
}

export function mcpProfile(): McpProfile | undefined {
  const clientId = process.env.SPITZLI_MCP_CONSENT_CLIENT_ID;
  const audience = process.env.SPITZLI_MCP_CONSENT_AUDIENCE;
  const origin = process.env.SPITZLI_MCP_CONSENT_ORIGIN;
  const storeUrlFile = process.env.SPITZLI_MCP_CONSENT_STORE_URL_FILE;
  const clientName = process.env.SPITZLI_MCP_CONSENT_CLIENT_NAME || "Spitzli MCP";
  if (!clientId && !audience && !origin && !storeUrlFile && process.env.SPITZLI_MCP_CONSENT_REQUIRED !== "true") return;
  if (!clientId || !audience || !origin || !storeUrlFile || clientName.length > 100) {
    throw new Error("Incomplete MCP consent configuration");
  }
  const url = new URL(origin);
  if (url.origin !== origin || (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url)))) {
    throw new Error("MCP consent needs an exact HTTPS or loopback origin");
  }
  return { clientId, audience, origin, clientName, storeUrlFile };
}

export function callbackMatches(registered: string, callback: string) {
  try {
    const target = new URL(registered);
    const actual = new URL(callback);
    return (target.protocol === "https:" || (target.protocol === "http:" && isLoopback(target)))
      && !target.username && !target.password && !target.hash
      && !actual.username && !actual.password && !actual.hash
      && actual.origin === target.origin && actual.pathname === target.pathname
      && Array.from(target.searchParams.entries()).every(([key, value]) => actual.searchParams.getAll(key).includes(value));
  } catch {
    return false;
  }
}

export function classifyMcpRequest(profile: McpProfile, request: AuthRequest) {
  const audienceScope = `urn:zitadel:iam:org:project:id:${profile.audience}:aud`;
  if (request.clientId !== profile.clientId) {
    return request.scope.includes(audienceScope) ? ErrorReason.UNAUTHORIZED_CLIENT : "unrelated";
  }
  if (!callbackMatches(request.redirectUri, request.redirectUri)) return ErrorReason.INVALID_REQUEST;
  if (!request.creationDate
      || Date.now() >= (Number(request.creationDate.seconds) + MCP_REQUEST_MAX_AGE_SECONDS) * 1_000) {
    return ErrorReason.INVALID_REQUEST;
  }
  if (request.prompt.includes(Prompt.NONE)) return ErrorReason.CONSENT_REQUIRED;
  const scopes = ["openid", audienceScope, "urn:zitadel:iam:org:project:role:apps.read"];
  return request.scope.length === scopes.length && scopes.every(scope => request.scope.includes(scope))
    ? "consent"
    : ErrorReason.INVALID_SCOPE;
}

function consentFields(
  profile: McpProfile, service: ServiceConfig, request: AuthRequest, requestId: string, session: ConsentSession,
  purpose: ConsentPurpose,
) {
  const instance = JSON.stringify([service.baseUrl, service.instanceHost, service.publicHost]);
  const sessionDigest = createHash("sha256").update(session.sessionToken).digest("base64url");
  return [purpose, profile.origin, instance, requestId, session.sessionId, sessionDigest, request.clientId,
    request.redirectUri, JSON.stringify([...request.scope].sort())];
}

export function consentLink(profile: McpProfile, service: ServiceConfig, request: AuthRequest, requestId: string, session: ConsentSession) {
  const proof = makeConsentProof(profile, service, request, requestId, session, "view");
  const link = new URL(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/mcp-consent`, profile.origin);
  link.search = new URLSearchParams({ requestId, sessionId: session.sessionId, proof }).toString();
  return link.href;
}

export function makeConsentProof(
  profile: McpProfile, service: ServiceConfig, request: AuthRequest, requestId: string, session: ConsentSession,
  purpose: ConsentPurpose,
) {
  return createSignedProof("mcp-consent", consentFields(profile, service, request, requestId, session, purpose), 300);
}

export function validConsentProof(
  profile: McpProfile, service: ServiceConfig, request: AuthRequest, requestId: string, session: ConsentSession, proof: string,
  purpose: ConsentPurpose,
) {
  return isSignedProofValid("mcp-consent", proof, consentFields(profile, service, request, requestId, session, purpose));
}
