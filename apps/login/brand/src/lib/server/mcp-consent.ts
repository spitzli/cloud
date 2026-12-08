import "server-only";

import { getSessionCookieById } from "@/lib/server/cookies";
import { classifyMcpRequest, mcpProfile, validConsentProof, type ConsentPurpose } from "@/lib/server/mcp-consent-policy";
import { getServiceConfig } from "@/lib/server/service-url";
import { isSessionValid, loadSession } from "@/lib/server/session";
import { getAuthRequest } from "@/lib/server/zitadel";
import { headers } from "next/headers";

export async function resolveMcpConsent(requestId: unknown, sessionId: unknown, proof: unknown, purpose: ConsentPurpose) {
  const profile = mcpProfile();
  if (!profile || typeof requestId !== "string" || !/^V2_[0-9]+$/.test(requestId)
      || typeof sessionId !== "string" || !/^[0-9]{1,24}$/.test(sessionId)
      || typeof proof !== "string" || proof.length > 100) return;

  const { serviceConfig } = getServiceConfig(await headers());
  const cookie = await getSessionCookieById({ sessionId });
  if (!cookie?.id || !cookie.token) return;
  const sessionProof = { sessionId: cookie.id, sessionToken: cookie.token };
  const { authRequest } = await getAuthRequest({ serviceConfig, authRequestId: requestId });
  if (!authRequest || classifyMcpRequest(profile, authRequest) !== "consent"
      || !validConsentProof(profile, serviceConfig, authRequest, requestId, sessionProof, proof, purpose)) return;

  const session = await loadSession(serviceConfig, cookie);
  const user = session?.factors?.user;
  if (!session || !user || !(await isSessionValid({ serviceConfig, session }))) return;
  return { profile, requestId, sessionId, proof, serviceConfig, authRequest, sessionProof, user };
}
