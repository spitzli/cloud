import "server-only";

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const projectIcons = ["grid", "cube", "globe", "rocket", "database", "lab"] as const;
export type ProjectIcon = (typeof projectIcons)[number];
type Project = { id: string; name: string | null; icon: ProjectIcon; personal: boolean };
type ProjectPage = { items: Project[]; nextCursor: string | null };

export function delegationBridge() {
  const core = process.env.SPITZLI_MCP_DELEGATION_CORE_URL;
  const issuer = process.env.SPITZLI_MCP_DELEGATION_ISSUER;
  const loginSecret = process.env.SPITZLI_MCP_DELEGATION_LOGIN_SECRET_FILE;
  const tokenSecret = process.env.SPITZLI_MCP_DELEGATION_TOKEN_SECRET_FILE;
  if (!core || !issuer || !loginSecret || !tokenSecret) throw new Error("Missing MCP delegation bridge settings");
  const origin = new URL(core);
  const isLocal = ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname);
  if (origin.origin !== core || (origin.protocol !== "https:" && !(origin.protocol === "http:" && isLocal))) {
    throw new Error("MCP delegation bridge requires an HTTPS or loopback origin");
  }
  const issuerUrl = new URL(issuer);
  const localIssuer = ["127.0.0.1", "[::1]", "localhost"].includes(issuerUrl.hostname);
  if (issuerUrl.origin !== issuer || (issuerUrl.protocol !== "https:" && !(issuerUrl.protocol === "http:" && localIssuer))) {
    throw new Error("Invalid MCP delegation issuer origin");
  }
  return { core, issuer: issuerUrl, loginSecret, tokenSecret };
}

async function post(operation: "projects" | "register" | "activate", data: object) {
  const config = delegationBridge();
  const path = operation === "activate" ? config.tokenSecret : config.loginSecret;
  const secret = (await readFile(path, "utf8")).trim();
  if (!/^[\x21-\x7e]{32,128}$/.test(secret)) throw new Error("Invalid MCP bridge credential");
  const reply = await fetch(`${config.core}/internal/mcp-delegations/${operation}`, {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify(data),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000),
  });
  if (!reply.ok) throw new Error("MCP delegation bridge rejected the request");
  return reply;
}

export async function delegationProjects(subject: string, after?: string): Promise<ProjectPage> {
  const reply = await post("projects", { subject, after });
  const value = await reply.json() as ProjectPage;
  const id = (input: unknown) => typeof input === "string" && /^[1-9][0-9]{0,18}$/.test(input);
  if (!Array.isArray(value.items) || value.items.length > 50
      || value.items.some(item => !id(item?.id) || !projectIcons.includes(item.icon)
        || (item.name !== null && (typeof item.name !== "string" || !item.name.trim()))
        || typeof item.personal !== "boolean")
      || (value.nextCursor !== null && !id(value.nextCursor))) {
    throw new Error("Invalid MCP delegation project page");
  }
  return value;
}

function codeHash(code: string) {
  return createHash("sha256").update(code).digest("hex");
}

export async function registerDelegation(subject: string, authRequest: string, projects: string[], code: string) {
  await post("register", { subject, authRequest, projects, codeHash: codeHash(code) });
}

export async function activateDelegation(code: string, accessToken: string): Promise<number> {
  const reply = await post("activate", { codeHash: codeHash(code), accessToken });
  const result = await reply.json() as { expiresIn: number };
  if (!Number.isInteger(result.expiresIn) || result.expiresIn < 1 || result.expiresIn > 900) {
    throw new Error("Invalid MCP delegation lifetime");
  }
  return result.expiresIn;
}
