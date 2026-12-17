import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { exactOrigin } from "./auth.js";
import { loadUiPlugins, type UiPluginRegistry } from "./plugin-registry.js";

const path = /^\/ui\/([a-f0-9]{64})\/$/;

export function createPluginHost(registry: UiPluginRegistry, consoleOrigin: string) {
  if (!registry.origin || registry.origin === consoleOrigin) throw new Error("Expected an isolated plugin origin");
  const host = new URL(registry.origin).host;
  return (request: Request): Response => {
    const url = new URL(request.url);
    const digest = path.exec(url.pathname)?.[1];
    const artifact = digest && registry.artifact(digest);
    if (url.host !== host || request.method !== "GET" || !artifact ||
        url.searchParams.size !== 2 || url.searchParams.get("parent") !== consoleOrigin ||
        !/^[a-zA-Z0-9_-]{43}$/.test(url.searchParams.get("channel") ?? "")) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const csp = [
      "default-src 'none'", `script-src 'sha256-${artifact.scriptHash}'`, `style-src 'sha256-${artifact.styleHash}'`,
      "img-src data:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'",
      `frame-ancestors ${consoleOrigin}`, "sandbox allow-scripts",
    ].join("; ");
    return new Response(artifact.html, { headers: {
      "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp,
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    } });
  };
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw new Error("Usage: bun apps/console/plugin-host.ts PATH_TO_CONFIG_JSON");
  const input = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (typeof input.consoleOrigin !== "string" ||
      typeof input.port !== "number" || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error("Invalid UI plugin host configuration");
  }
  const consoleOrigin = exactOrigin(input.consoleOrigin, true);
  const registry = loadUiPlugins(input.uiPlugins, dirname(file), consoleOrigin);
  if (!registry?.origin) throw new Error("Configure the isolated UI plugin origin and releases");
  Bun.serve({ hostname: "127.0.0.1", port: input.port, maxRequestBodySize: 1024, fetch: createPluginHost(registry, consoleOrigin) });
}
