import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type ConsoleConfig = {
  origin: string;
  coreOrigin: string;
  issuer: string;
  clientId: string;
  scopes: string;
  bind: string;
  port: number;
  key: Buffer;
};

export function exactOrigin(input: string, allowLoopback: boolean): string {
  const url = new URL(input);
  const loopback = allowLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (input !== url.origin || (url.protocol !== "https:" && !loopback)) {
    throw new Error("Expected an exact HTTPS origin or an explicitly allowed loopback origin");
  }
  return input;
}

export function loadConfig(file: string): ConsoleConfig {
  const input = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  function required(key: string): string {
    const value = input[key];
    if (typeof value !== "string" || !value) throw new Error(`Missing Console setting ${key}`);
    return value;
  }
  const keyFile = resolve(dirname(file), required("sessionKeyFile"));
  const metadata = statSync(keyFile);
  if (!metadata.isFile() || metadata.uid !== process.geteuid?.() || (metadata.mode & 0o077)) {
    throw new Error("The Console session key must be a private file owned by the service user");
  }
  const raw = readFileSync(keyFile, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(raw)) throw new Error("Expected a 32-byte hexadecimal Console session key");
  const port = input.port ?? 3000;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Console port");
  const bind = input.bind ?? "127.0.0.1";
  if (typeof bind !== "string" || !bind) throw new Error("Invalid Console bind address");
  return {
    origin: exactOrigin(required("origin"), false),
    coreOrigin: exactOrigin(required("coreOrigin"), true),
    issuer: exactOrigin(required("issuer"), true),
    clientId: required("clientId"),
    scopes: required("scopes"),
    bind, port,
    key: Buffer.from(raw, "hex"),
  };
}

export const random = () => randomBytes(32).toString("base64url");
export const now = () => Math.floor(Date.now() / 1000);
export const challenge = (value: string) => createHash("sha256").update(value).digest("base64url");

export function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const COOKIE_OPTIONS = "Path=/; Secure; HttpOnly; SameSite=Lax";

export function sealCookie(
  config: ConsoleConfig, name: string, data: Record<string, unknown>, expires: number,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.key, iv);
  cipher.setAAD(Buffer.from(name));
  const value = Buffer.concat([iv, cipher.update(JSON.stringify({ ...data, expires })), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  if (value.length > 3800) throw new Error("Console session exceeds the cookie size limit");
  return `${name}=${value}; ${COOKIE_OPTIONS}; Max-Age=${Math.max(0, expires - now())}`;
}

export function clearCookie(name: string): string {
  return `${name}=; ${COOKIE_OPTIONS}; Max-Age=0`;
}

export function openCookie<T extends { expires: number }>(
  config: ConsoleConfig, request: Request, name: string,
): T | undefined {
  const field = request.headers.get("cookie")?.split(";").map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${name}=`));
  if (field?.length !== 1) return;
  const raw = field[0]!.slice(name.length + 1);
  if (!/^[A-Za-z0-9_-]{38,3800}$/.test(raw)) return;
  try {
    const value = Buffer.from(raw, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", config.key, value.subarray(0, 12));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(value.subarray(-16));
    const data = JSON.parse(Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString()) as T;
    if (Number.isSafeInteger(data.expires) && data.expires > now()) return data;
  } catch {
    // Invalid browser state is handled like an expired session.
  }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function discovery(config: ConsoleConfig, fetcher: Fetch) {
  let cached: { value: { authorize: string; token: string }; expires: number } | undefined;
  return async () => {
    if (cached && cached.expires > now()) return cached.value;
    const response = await fetcher(`${config.issuer}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error("Console issuer discovery failed");
    const meta = await response.json() as { issuer: string; authorization_endpoint: string; token_endpoint: string };
    if (meta.issuer !== config.issuer) throw new Error("Console issuer mismatch");
    for (const endpoint of [meta.authorization_endpoint, meta.token_endpoint]) {
      const url = new URL(endpoint);
      if (url.origin !== config.issuer || url.username || url.password || url.search || url.hash) {
        throw new Error("Unexpected Console issuer endpoint");
      }
    }
    const value = { authorize: meta.authorization_endpoint, token: meta.token_endpoint };
    cached = { value, expires: now() + 300 };
    return value;
  };
}
