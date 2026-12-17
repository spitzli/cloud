import "server-only";

import { createClient } from "@redis/client";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { mcpProfile, type McpProfile, MCP_REQUEST_MAX_AGE_SECONDS } from "@/lib/server/mcp-consent-policy";
import { delegationBridge } from "@/lib/server/mcp-delegation-bridge";

function makeStoreClient(url: string) {
  return createClient({
    url,
    RESP: 2,
    socket: { connectTimeout: 1_000, reconnectStrategy: false },
    disableOfflineQueue: true,
    disableClientInfo: true,
  });
}

async function withStore<T>(profile: McpProfile, run: (client: ReturnType<typeof makeStoreClient>) => Promise<T>): Promise<T> {
  const credentials = (await readFile(profile.storeUrlFile, "utf8")).trim();
  const url = new URL(credentials);
  if (!["redis:", "rediss:"].includes(url.protocol)) throw new Error("Invalid MCP decision store protocol");
  const client = makeStoreClient(url.href);
  client.on("error", () => {});
  try {
    await client.connect();
    return await run(client);
  } finally {
    if (client.isOpen) client.destroy();
  }
}

export async function checkMcpConsentStore() {
  const profile = mcpProfile();
  if (!profile) return;
  delegationBridge();
  await withStore(profile, client => client.withAbortSignal(AbortSignal.timeout(1_000)).ping());
}

export async function claimMcpDecision(profile: McpProfile, requestId: string) {
  const digest = createHash("sha256").update(JSON.stringify([profile.origin, profile.clientId, requestId])).digest("hex");
  const key = `spitzli:mcp-consent:v1:${digest}`;
  // Keep the claim even when issuer finalization times out. The outcome could already exist.
  return withStore(profile, async client => {
    const result = await client.withAbortSignal(AbortSignal.timeout(1_000)).set(key, "claimed", {
      condition: "NX",
      expiration: { type: "EX", value: MCP_REQUEST_MAX_AGE_SECONDS },
    });
    return result === "OK";
  });
}
