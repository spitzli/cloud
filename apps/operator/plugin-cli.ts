#!/usr/bin/env bun
// Node 24 and Bun entry point. Keep bearer tokens out of process arguments.
import { open } from "node:fs/promises";
import { constants } from "node:fs";
import type { Command, Method } from "./plugin-client.js";

const sdk = await import(new URL("./plugin-client.ts", import.meta.url).href) as typeof import("./plugin-client.js");
const usage = `Usage: plugin-cli.ts catalog | openapi | describe ID | operation-id
       plugin-cli.ts METHOD ID [--confirm] < request.json
Methods: ${sdk.methods.join(", ")}
Set SPITZLI_OPERATOR_ORIGIN and SPITZLI_OPERATOR_TOKEN_FILE.
Control writes also require SPITZLI_OPERATOR_STEP_UP_FILE.
Pass the original operationId and revision on retries.`;

async function credential(path: string | undefined) {
  if (!path) throw new sdk.PluginError(401);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 32768)
      throw new sdk.PluginError(401);
    const value = (await handle.readFile("utf8")).trimEnd();
    if (!value || /\s/.test(value)) throw new sdk.PluginError(401);
    return value;
  } finally {
    await handle.close();
  }
}

async function body() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 131072) throw new sdk.PluginError(413);
    chunks.push(bytes);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"), (_, v: unknown) => {
    if (typeof v === "number" && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))
      throw new sdk.PluginError(400);
    return v;
  });
  if (!sdk.isObject(value) || Object.hasOwn(value, "method")) throw new sdk.PluginError(400);
  return value;
}

async function main() {
  const [method, id, confirmation, ...extra] = process.argv.slice(2);
  if (!method || method === "--help") {
    console.log(usage);
    return;
  }
  if (method === "operation-id" && !id) {
    console.log(sdk.operationId());
    return;
  }
  if (extra.length || (confirmation && confirmation !== "--confirm")) throw new sdk.PluginError(400);
  const reading = method === "openapi" || method === "catalog";
  if (
    reading
      ? id !== undefined
      : !sdk.installationId(id) || !(method === "describe" || sdk.methods.includes(method as Method))
  )
    throw new sdk.PluginError(400);
  const control = !reading && method !== "describe" && method !== "invoke" && method !== "diagnostics";
  if (control && !confirmation) throw new sdk.PluginError(400);
  const client = sdk.operatorClient({
    origin: process.env.SPITZLI_OPERATOR_ORIGIN ?? "",
    accessToken: await credential(process.env.SPITZLI_OPERATOR_TOKEN_FILE),
    stepUp: control ? await credential(process.env.SPITZLI_OPERATOR_STEP_UP_FILE) : undefined,
  });
  if (method === "openapi") return client.openapi();
  if (method === "catalog") return client.catalog();
  if (method === "describe" || method === "invoke") {
    const plugin = (await client.catalog()).find((i) => i.id === id);
    if (!plugin) throw new sdk.PluginError(404);
    if (method === "describe") return plugin;
    const input = await body();
    const action = plugin.actions.find((a) => a.name === input.action);
    if (!action || plugin.state !== "active" || !plugin.grants.includes(action.permission))
      throw new sdk.PluginError(403);
    if (input.revision !== plugin.revision) throw new sdk.PluginError(409);
    if (action.write && !confirmation) throw new sdk.PluginError(400);
    return client.execute(id!, { method, ...input } as Command);
  }
  return client.execute(id!, { method, ...(await body()) } as Command);
}
try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(
    error instanceof sdk.PluginError
      ? error.message
      : "Plugin request failed. Check the operator origin, credential files and request.",
  );
  process.exitCode = 1;
}
