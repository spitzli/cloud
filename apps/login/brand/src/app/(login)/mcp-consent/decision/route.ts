import { resolveMcpConsent } from "@/lib/server/mcp-consent";
import { registerDelegation } from "@/lib/server/mcp-delegation-bridge";
import { callbackMatches, mcpProfile } from "@/lib/server/mcp-consent-policy";
import { claimMcpDecision } from "@/lib/server/mcp-consent-store";
import { readMcpForm } from "@/lib/server/mcp-form";
import { createLogger } from "@/lib/server/logger";
import { createCallback } from "@/lib/server/zitadel";
import { create } from "@zitadel/client";
import { ErrorReason } from "@zitadel/proto/zitadel/oidc/v2/authorization_pb";
import { CreateCallbackRequestSchema } from "@zitadel/proto/zitadel/oidc/v2/oidc_service_pb";
import { NextResponse } from "next/server";

const privateHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const logger = createLogger("mcp-consent");

export async function POST(request: Request) {
  const profile = mcpProfile();
  if (!profile || request.headers.get("origin") !== profile.origin) {
    return new Response(null, { status: 403, headers: privateHeaders });
  }
  const input = await readMcpForm(request, 2048);
  if (!input) {
    return new Response(null, { status: 400, headers: privateHeaders });
  }
  const decision = input.get("decision");
  if (decision !== "allow" && decision !== "deny") {
    return new Response(null, { status: 400, headers: privateHeaders });
  }
  const projects = input.getAll("project");
  if (decision === "allow"
      && (projects.length < 1 || projects.length > 32 || projects.some(id => !/^[1-9][0-9]{0,18}$/.test(id)))) {
    return new Response(null, { status: 400, headers: privateHeaders });
  }
  try {
    const context = await resolveMcpConsent(input.get("requestId"), input.get("sessionId"), input.get("proof"), decision);
    const claimed = context && await claimMcpDecision(context.profile, context.requestId).catch(() => undefined);
    if (context && claimed === undefined) {
      logger.warn("MCP consent decision store unavailable");
      return new Response(null, { status: 503, headers: privateHeaders });
    }
    if (context && claimed) {
      const { callbackUrl } = await createCallback({
        serviceConfig: context.serviceConfig,
        req: create(CreateCallbackRequestSchema, {
          authRequestId: context.requestId,
          callbackKind: decision === "allow"
            ? { case: "session", value: context.sessionProof }
            : { case: "error", value: { error: ErrorReason.ACCESS_DENIED } },
        }),
        mcpConsentProof: context.proof,
      });
      if (callbackMatches(context.authRequest.redirectUri, callbackUrl)) {
        if (decision === "allow") {
          const parameters = new URL(callbackUrl).searchParams;
          const codes = parameters.getAll("code");
          if (parameters.has("error") || codes.length !== 1 || !codes[0] || codes[0].length > 4096) {
            throw new Error("Missing MCP authorization code");
          }
          await registerDelegation(context.user.id, context.requestId, projects, codes[0]);
        }
        logger.info("MCP consent decision", {
          authRequestId: context.requestId, clientId: context.profile.clientId, principal: context.user.id, decision,
        });
        return NextResponse.redirect(callbackUrl, { status: 303, headers: privateHeaders });
      }
    }
  } catch {
    // An already-finalized request or expired session may no longer be loaded.
  }
  return NextResponse.redirect(new URL(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/mcp-consent`, profile.origin), {
    status: 303, headers: privateHeaders,
  });
}
