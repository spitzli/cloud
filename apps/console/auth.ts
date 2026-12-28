import { parseBranding, type Branding } from "./branding.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadUiPlugins, type UiPluginRegistry } from "./plugin-registry.js";

export type ConsoleConfig = {
  origin: string;
  managedServices?: string[];
  operatorIam?: boolean;
  providerSettings?: boolean;
  cloudflareLive?: boolean;
  computeLive?: boolean;
  stripeLive?: boolean;
  runnerArchitectures?: string[];
  billingInstallation?: string;
  customerBilling?: {origin:string;tokenFile:string};
  stripePlugin?: { origin: string; tokenFile: string };
  basePath?: string; // Operator mount only.
  coreOrigin: string;
  issuer: string;
  clientId: string;
  scopes: string;
  bind: string;
  port: number;
  key: Buffer;
  branding?: Branding;
  accounts?: AccountSignInConfig;
  uiPlugins?: UiPluginRegistry;
  /** The reverse proxy overwrites X-Real-IP, so a loopback peer's value is trusted. */
  trustProxyIp?: boolean;
};

export type AccountSignInConfig = {
  clientId: string;
  scopes: string;
  registrationOrganization?: string;
  registration?: false | { scopes?: string; prompt?: "create" | false };
};

export function exactOrigin(input: string, allowLoopback: boolean): string {
  const url = new URL(input);
  const loopback = allowLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (input !== url.origin || (url.protocol !== "https:" && !loopback)) {
    throw new Error("Expected an exact HTTPS origin or an explicitly allowed loopback origin");
  }
  return input;
}

function exactIssuer(input: string): string {
  const url = new URL(input);
  const host = url.hostname;
  const loopback = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(host);
  // PostgreSQL serializes these IPv6 forms with dotted IPv4 octets.
  const dotted = /^\[::(?:ffff:)?[0-9a-f]+:[0-9a-f]+\]$/.test(host);
  if ((url.protocol !== "https:" && !loopback) || input.length > 2048 || input.endsWith("/")
    || (!host.startsWith("[") && !/^[a-z0-9._-]+$/.test(host)) || dotted
    || input !== url.origin + (url.pathname === "/" ? "" : url.pathname)) {
    throw new Error("Expected a canonical OIDC issuer URL");
  }
  return input;
}

export function accountRegistration(account: AccountSignInConfig): { scopes: string; prompt?: "create" } | undefined {
  if (account.registration === false) return;
  if (account.registration) {
    const scopes = account.registration.scopes;
    return {
      scopes: scopes ? `${account.scopes} ${scopes}` : account.scopes,
      prompt: account.registration.prompt === false ? undefined : "create",
    };
  }
  if (account.registrationOrganization) {
    return { scopes: `${account.scopes} urn:zitadel:iam:org:id:${account.registrationOrganization}`, prompt: "create" };
  }
}

function validRegistration(value: unknown): value is AccountSignInConfig["registration"] {
  if (value === undefined || value === false) return true;
  if (typeof value !== "object" || !value || Array.isArray(value)) return false;
  const { scopes, prompt } = value as Record<string, unknown>;
  // RFC 6749 scope tokens allow printable ASCII except double quotes and backslashes.
  return Object.keys(value).every(key => key === "scopes" || key === "prompt")
    && (prompt === undefined || prompt === false || prompt === "create")
    && (scopes === undefined || (typeof scopes === "string" && scopes.trim() === scopes
      && /^[!#-\x5b\x5d-~]+(?: [!#-\x5b\x5d-~]+)*$/.test(scopes)));
}

export function operatorBasePath(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !/^\/[a-z0-9-]+$/.test(value)) throw new Error("Invalid operator basePath");
  return value;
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
  let accounts: AccountSignInConfig | undefined;
  if (input.accounts !== undefined) {
    const account = input.accounts as Record<string, unknown> | null;
    if (!account || typeof account.clientId !== "string" || account.clientId === required("clientId")
      || !/^[!-~]{1,256}$/.test(account.clientId)
      || typeof account.scopes !== "string" || !account.scopes.split(/\s+/).includes("openid")
      || !account.scopes.split(/\s+/).includes("email")
      || account.scopes.split(/\s+/).some(scope => scope.startsWith("urn:zitadel:iam:org:id:") || scope.startsWith("urn:zitadel:iam:org:domain:"))
      || (account.registrationOrganization !== undefined && (typeof account.registrationOrganization !== "string"
        || !/^[1-9][0-9]{0,19}$/.test(account.registrationOrganization)))
      || !validRegistration(account.registration)
      || (account.registrationOrganization !== undefined && typeof account.registration === "object")) {
      throw new Error("Invalid dedicated Console account identity profile");
    }
    accounts = { clientId: account.clientId, scopes: account.scopes,
      registrationOrganization: account.registrationOrganization, registration: account.registration };
  }
  const runnerArchitectures = input.runnerArchitectures;
  if (runnerArchitectures !== undefined && (!Array.isArray(runnerArchitectures) || !runnerArchitectures.length ||
      runnerArchitectures.some(a=>typeof a!=="string"||!/^[a-z0-9_-]{1,24}$/.test(a)))) throw new Error("Invalid runner architectures");
  const managedServices = input.managedServices;
  if (managedServices !== undefined && (!Array.isArray(managedServices) || managedServices.some(s =>
      typeof s !== "string" || !["zitadel", "hetzner", "cloudflare", "dedicated-vm"].includes(s)) ||
      new Set(managedServices).size !== managedServices.length)) throw new Error("Invalid managedServices");
  let stripePlugin: ConsoleConfig["stripePlugin"];
  if (input.stripePlugin !== undefined) {
    const stripe = input.stripePlugin as Record<string, unknown> | null;
    if (!stripe || typeof stripe.origin !== "string" || typeof stripe.tokenFile !== "string" || !stripe.tokenFile.trim()
      || Object.keys(stripe).some(k => k !== "origin" && k !== "tokenFile")) throw new Error("Invalid stripePlugin");
    const local = new URL(stripe.origin);
    if (local.origin !== stripe.origin || local.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(local.hostname)) {
      throw new Error("Expected an HTTP loopback origin for stripePlugin");
    }
    stripePlugin = { origin: stripe.origin, tokenFile: resolve(dirname(file), stripe.tokenFile) };
  }
  let customerBilling: ConsoleConfig["customerBilling"];
  if (input.customerBilling !== undefined) {
    const stripe = input.customerBilling as Record<string, unknown> | null;
    if (!stripe || typeof stripe.origin !== "string" || typeof stripe.tokenFile !== "string" || !stripe.tokenFile.trim()
      || Object.keys(stripe).some(k => k !== "origin" && k !== "tokenFile")) throw new Error("Invalid customerBilling");
    const local = new URL(stripe.origin);
    if (local.origin !== stripe.origin || local.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(local.hostname)) {
      throw new Error("Expected an HTTP loopback origin for customerBilling");
    }
    customerBilling = { origin: stripe.origin, tokenFile: resolve(dirname(file), stripe.tokenFile) };
  }
  if (input.trustProxyIp !== undefined && typeof input.trustProxyIp !== "boolean") throw new Error("Invalid Console proxy trust");
  const origin = exactOrigin(required("origin"), false);
  return {
    origin,
    ...(input.basePath === undefined ? {} : { basePath: operatorBasePath(input.basePath) }),
    uiPlugins: loadUiPlugins(input.uiPlugins, dirname(file), origin),
    coreOrigin: exactOrigin(required("coreOrigin"), true),
    issuer: exactIssuer(required("issuer")),
    clientId: required("clientId"),
    scopes: required("scopes"),
    operatorIam: input.operatorIam===true,
    computeLive:input.computeLive===true, stripeLive:input.stripeLive===true,
    cloudflareLive: input.cloudflareLive === true, providerSettings: input.providerSettings === true, runnerArchitectures,
    bind, port, accounts, managedServices, stripePlugin, customerBilling, billingInstallation: typeof input.billingInstallation==="string" ? input.billingInstallation : undefined, branding: parseBranding(input.branding),
    trustProxyIp: input.trustProxyIp === true,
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

const COOKIE_OPTIONS = "Secure; HttpOnly; SameSite=Lax";

/** Largest sealed value one cookie carries. */
export const COOKIE_VALUE_LIMIT = 3800;

/** AES-GCM sealed, base64url value bound to `name`; callers pick the cookie layout. */
export function sealValue(
  config: Pick<ConsoleConfig, "key">, name: string, data: Record<string, unknown>, expires: number,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", config.key, iv);
  cipher.setAAD(Buffer.from(name));
  return Buffer.concat([iv, cipher.update(JSON.stringify({ ...data, expires })), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

export function setCookie(name: string, value: string, expires: number, path = "/"): string {
  return `${name}=${value}; Path=${path}; ${COOKIE_OPTIONS}; Max-Age=${Math.max(0, expires - now())}`;
}

export function sealCookie(
  config: ConsoleConfig, name: string, data: Record<string, unknown>, expires: number, path = "/",
): string {
  const value = sealValue(config, name, data, expires);
  if (value.length > COOKIE_VALUE_LIMIT) throw new Error("Console session exceeds the cookie size limit");
  return setCookie(name, value, expires, path);
}

export function clearCookie(name: string, path = "/"): string {
  return setCookie(name, "", 0, path);
}

/** The raw value of exactly one cookie called `name`. */
export function cookieValue(request: Request, name: string): string | undefined {
  const field = request.headers.get("cookie")?.split(";").map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${name}=`));
  return field?.length === 1 ? field[0]!.slice(name.length + 1) : undefined;
}

export function openCookie<T extends { expires: number }>(
  config: ConsoleConfig, request: Request, name: string,
): T | undefined {
  const raw = cookieValue(request, name);
  return raw === undefined ? undefined : openValue<T>(config, name, raw);
}

/** Open a value of [`sealValue`]; `limit` allows values spread over several cookies. */
export function openValue<T extends { expires: number }>(
  config: Pick<ConsoleConfig, "key">, name: string, raw: string, limit = COOKIE_VALUE_LIMIT,
): T | undefined {
  if (raw.length > limit || !/^[A-Za-z0-9_-]{38,}$/.test(raw)) return;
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

export function discovery(config: Pick<ConsoleConfig, "issuer">, fetcher: Fetch) {
  const issuerOrigin = new URL(config.issuer).origin;
  let cached: { value: { authorize: string; token: string }; expires: number } | undefined;
  return async () => {
    if (cached && cached.expires > now()) return cached.value;
    const response = await fetcher(`${config.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error("Console issuer discovery failed");
    const meta = await response.json() as { issuer: string; authorization_endpoint: string; token_endpoint: string };
    if (meta.issuer !== config.issuer) throw new Error("Console issuer mismatch");
    for (const endpoint of [meta.authorization_endpoint, meta.token_endpoint]) {
      const url = new URL(endpoint);
      if (url.origin !== issuerOrigin || url.username || url.password || url.search || url.hash) {
        throw new Error("Unexpected Console issuer endpoint");
      }
    }
    const value = { authorize: meta.authorization_endpoint, token: meta.token_endpoint };
    cached = { value, expires: now() + 300 };
    return value;
  };
}

export function authorizationCode(
  config: Pick<ConsoleConfig, "issuer" | "clientId" | "scopes">,
  fetcher: Fetch,
  callback: string,
) {
  const oidc = discovery(config, fetcher);
  return {
    /** `maxAge: 0` asks the IdP for a fresh authentication (OIDC `max_age`). */
    async begin(scopes = config.scopes, prompt?: "create" | "login", maxAge?: number) {
      const provider = await oidc();
      const state = random(), verifier = random();
      const destination = new URL(provider.authorize);
      destination.search = new URLSearchParams({
        client_id: config.clientId, response_type: "code", redirect_uri: callback,
        scope: scopes, state, code_challenge: challenge(verifier), code_challenge_method: "S256",
        ...(prompt ? { prompt } : {}),
        ...(maxAge !== undefined ? { max_age: String(maxAge) } : {}),
      }).toString();
      return { destination: destination.href, state, verifier };
    },
    /** `idToken: true` also returns the ID token (operator step-up evidence). */
    async exchange(code: string, verifier: string, { idToken: keepIdToken = false } = {}) {
      const provider = await oidc();
      const response = await fetcher(provider.token, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code", client_id: config.clientId,
          redirect_uri: callback, code, code_verifier: verifier,
        }),
      });
      if (!response.ok) return;
      const token = await response.json() as { access_token?: string; token_type?: string; expires_in?: number; id_token?: unknown };
      if (!token.access_token || !/^[!-~]{1,12288}$/.test(token.access_token) || token.token_type?.toLowerCase() !== "bearer" ||
          typeof token.expires_in !== "number" || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) return;
      // The ID token is kept only as step-up evidence; Core verifies it and
      // accepts at most 12288 characters. Callers handle tokens they cannot store.
      const idToken = keepIdToken && typeof token.id_token === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token.id_token)
        && token.id_token.length <= 12288 ? token.id_token : undefined;
      return { accessToken: token.access_token, expires: now() + Math.min(token.expires_in, 3600), ...(idToken ? { idToken } : {}) };
    },
  };
}
