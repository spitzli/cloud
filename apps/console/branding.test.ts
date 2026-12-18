import { expect, test } from "bun:test";
import { createOperator } from "../operator/server.js";
import { parseBranding } from "./branding.js";
import { createConsole } from "./server.js";
import { now, sealCookie, type ConsoleConfig } from "./auth.js";

const config: ConsoleConfig = {
  origin: "https://console.example", issuer: "https://issuer.example", coreOrigin: "https://core.example",
  clientId: "demo", scopes: "openid", bind: "127.0.0.1", port: 3000, key: Buffer.alloc(32),
};
const branding = { productName: "A & B<Cloud>", accentSuffix: "<Cloud>", light: { accent: "#345678" }, dark: { accent: "#cdefab" } };

test("deployment settings only allow known palette tokens, colors and a matching suffix", () => {
  expect(parseBranding(undefined)).toBeUndefined();
  for (const invalid of [null, {}, { productName: " " }, { ...branding, accentSuffix: "Other" },
    { ...branding, light: { accent: "#fff; color:red" } }, { ...branding, dark: { unexpected: "#ffffff" } }]) {
    expect(() => parseBranding(invalid)).toThrow();
  }
});

test("concurrent panels scope the wordmark, navigation, error pages and CSS to the deployment", async () => {
  const console = createConsole(config);
  const staff = createOperator({ ...config, branding }, async () => Response.json({ items: [] }));
  const cookie = sealCookie(config, "__Host-spitzli-operator-session", { accessToken: "fixture", csrf: "fixture" }, now() + 60).split(";")[0]!;
  const request = (path: string) => new Request(config.origin + path, { headers: { cookie } });
  const [customers, entry, error, css, defaults] = await Promise.all([
    staff(request("/customers")), console(request("/")), staff(request("/missing")),
    staff(request("/console.css")), console(request("/console.css")),
  ]);
  const html = await customers.text();
  expect(html).toContain("A &amp; B<span>&lt;Cloud&gt;</span>");
  expect(html).toContain('href="/customers" aria-current="page"');
  expect(html).not.toContain('href="/updates"');
  expect(html).not.toContain("Spitzli Cloud");
  expect(html).toContain("Keine Einladungen.");
  expect((await error.text())).toContain("A &amp; B&lt;Cloud&gt;");
  expect(await entry.text()).toContain('data-icon="mark"');
  const styles = await css.text();
  expect(styles).toContain("--sz-teal-700:#345678");
  expect(styles).toContain("--sz-teal-700:#cdefab");
  expect(styles).toContain("data:font/woff2;base64,");
  expect(styles).not.toContain("./assets/");
  expect(await defaults.text()).not.toContain("#345678");
});
