import { readFileSync, statSync } from "node:fs";

function privateValue(path: string | undefined, setting: string): string {
  if (!path) throw new Error(`Missing ${setting}`);
  const info = statSync(path);
  if (!info.isFile() || (info.mode & 0o077) || info.uid !== process.geteuid?.()) {
    throw new Error(`${setting} needs a private file owned by the service user`);
  }
  const value = readFileSync(path, "utf8").trim();
  if (!value) throw new Error(`Empty ${setting}`);
  return value;
}

export function privateURL(path: string | undefined, setting: string): URL {
  const value = privateValue(path, setting);
  try { return new URL(value); } catch { throw new Error(`Invalid URL in ${setting}`); }
}

function origin(value: string | undefined, allowLocal: boolean): string {
  if (!value) throw new Error("Missing issuer or Console origin");
  const url = new URL(value);
  if (value !== url.origin || (url.protocol !== "https:" &&
      !(allowLocal && url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Expected an exact HTTPS origin");
  }
  return value;
}

export function profileSettings(env = process.env) {
  const local = env.SPITZLI_AUTH_LOCAL_HTTP === "true";
  const authOrigin = origin(env.SPITZLI_AUTH_ORIGIN, local);
  const consoleOrigin = origin(env.SPITZLI_AUTH_CONSOLE_ORIGIN, false);
  if (authOrigin === consoleOrigin) throw new Error("Configure distinct Auth and Console origins");
  const registration = env.SPITZLI_AUTH_REGISTRATION ?? "closed";
  if (!["closed", "open"].includes(registration)) throw new Error("Expected open or closed registration");
  return { authOrigin, consoleOrigin, openRegistration: registration === "open" };
}

export function loadSettings(env = process.env) {
  const profile = profileSettings(env);
  const secret = privateValue(env.SPITZLI_AUTH_SECRET_FILE, "SPITZLI_AUTH_SECRET_FILE");
  if (!/^[a-f0-9]{64}$/i.test(secret)) throw new Error("Expected 32 random bytes encoded as hex");
  const port = Number(env.SPITZLI_AUTH_PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Auth port");
  const database = privateURL(env.SPITZLI_AUTH_DATABASE_URL_FILE, "SPITZLI_AUTH_DATABASE_URL_FILE");
  if (!["postgresql:", "postgres:"].includes(database.protocol)) throw new Error("Expected a PostgreSQL connection URL");
  return { ...profile, secret, port, databaseURL: database.href };
}

export type Settings = ReturnType<typeof loadSettings>;

export function clients(settings: Pick<Settings, "authOrigin" | "consoleOrigin">) {
  return [
    { id: "spitzli-console", audience: `${settings.authOrigin}/resources/api`, callback: `${settings.consoleOrigin}/api/auth/callback` },
    { id: "spitzli-account", audience: `${settings.authOrigin}/resources/accounts`, callback: `${settings.consoleOrigin}/api/account/callback` },
  ];
}
