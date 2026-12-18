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
  expect(await entry.text()).toContain('class="brand-logo" role="img" aria-label="Spitzli Cloud"');
  const styles = await css.text();
  expect(styles).toContain("--sz-teal-700:#345678");
  expect(styles).toContain("--sz-teal-700:#cdefab");
  expect(styles).toContain("data:font/woff2;base64,");
  expect(styles).not.toContain("./assets/");
  expect(await defaults.text()).not.toContain("#345678");
});

test("logos are bounded local PNG data and both variants go into the stylesheet", async () => {
  const logo = "data:image/png;base64,iVBORw0KGgoAAAAB";
  const darkLogo = "data:image/png;base64,iVBORw0KGgoAAAAC";
  for (const invalid of [{ darkLogo }, { logo: "https://example.test/a.png" }, { logo: logo + "')" },
    { logo: logo + "x".repeat(131072) }, { logo: "data:image/svg+xml;base64,abcd" }]) {
    expect(() => parseBranding({ ...branding, ...invalid })).toThrow();
  }
  const app = createConsole({ ...config, branding: { ...branding, logo, darkLogo, favicon: logo, darkFavicon: darkLogo } });
  const html = await (await app(new Request(config.origin))).text();
  expect(html).not.toContain("data:image/png");
  const paths = [...html.matchAll(/href="(\/account\/favicon[^"]+\.png)"/g)].map(match => match[1]!);
  expect(paths).toHaveLength(2);
  expect(html).toContain(`media="(prefers-color-scheme: dark)" href="${paths[1]}"`);
  for (const [index, path] of paths.entries()) {
    const response = await app(new Request(config.origin + path));
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toContain("immutable");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.toString("base64")).toBe((index ? darkLogo : logo).split(",")[1]!);
    const etag = response.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect((await app(new Request(config.origin + path, { headers: { "if-none-match": etag } }))).status).toBe(304);
    const head = await app(new Request(config.origin + path, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
  }
  const head = await app(new Request(config.origin + "/console.css", { method: "HEAD" }));
  expect(head.status).toBe(200);
  expect(head.body).toBeNull();
  expect(html).toContain('role="img" aria-label="A &amp; B&lt;Cloud&gt;"');
  const css = await (await app(new Request(config.origin + "/console.css"))).text();
  expect(css).toContain(logo);
  expect(css).toContain(darkLogo);
});

test("customer navigation distinguishes account actions, organization and instance pages", async () => {
  const app = createConsole({ ...config, accounts: { clientId: "account", scopes: "openid email" } }, async url => {
    if (url.endsWith("/organizations/15")) return Response.json({ id: "15", name: "Team & Co", role: "member" });
    if (url.endsWith("/instances")) return Response.json({ items: [{ id: "33", slug: "demo", state: "pending", offering: "demo", address: "demo.test" }] });
    if (url.endsWith("/offerings")) return Response.json({ offerings: [] });
    return Response.json({ items: [] });
  });
  const cookie = sealCookie(config, "__Host-spitzli-account-session", { accessToken: "fixture" }, now() + 60).split(";")[0]!;
  const open = async (path: string) => (await app(new Request(config.origin + path, { headers: { cookie } }))).text();
  const base = "/account/organizations/15/instances";
  const account = await open("/account");
  expect(account).toContain('href="/account" aria-current="page"');
  expect(account.indexOf('href="/account/iam-projects"')).toBeGreaterThan(account.indexOf("<main"));
  const list = await open(base);
  expect(list).toContain(`href="${base}" aria-current="page"`);
  expect(list).not.toContain('href="/account" aria-current');
  expect(list).not.toContain("workspace-invitations");
  expect(list).toContain("Team &amp; Co");
  expect(list).toMatch(/class="page-actions">.*data-refresh="5".*Instanz erstellen/);
  expect(await open(base + "/new")).toContain(`href="${base}" aria-current="location"`);
});

test("navigation colors and light-only mode are independent of content colors", async () => {
  const palette = { sidebarBackground: "#153040", sidebarText: "#ffffff" };
  const app = createConsole({ ...config, branding: { ...branding, colorScheme: "light", light: palette } });
  const html = await (await app(new Request(config.origin + "/missing"))).text();
  expect(html).toContain('data-spitzli-theme="light"');
  expect(html).toMatch(/class="rail">[^]*class="brand"[^]*class="sidebar"[^]*<header>/);
  const css = await (await app(new Request(config.origin + "/console.css"))).text();
  expect(css).toContain("--sz-sidebar-bg:#153040;");
  expect(css).toContain("--sz-sidebar-fg:#ffffff;");
  expect(css).not.toContain("--sz-canvas:#153040");
  expect(() => parseBranding({ ...branding, colorScheme: "invalid" })).toThrow();
  expect(() => parseBranding({ ...branding, light: { sidebarText: "#fff; color:red" } })).toThrow();
});

test("account roles and return navigation use the localized parent header", async () => {
  const app = createConsole({ ...config, accounts: { clientId: "account", scopes: "openid email" } }, async () =>
    Response.json({ workspace: "22", canManageAdmins: true, items: [{ principal: "7", role: "owner" }] }));
  const cookie = sealCookie(config, "__Host-spitzli-account-session", { accessToken: "fixture" }, now() + 60).split(";")[0]!;
  const response = await app(new Request(config.origin + "/account/projects/33/iam", { headers: { cookie } }));
  const html = await response.text();
  expect(html).toContain('class="notice">Inhaber</span>');
  expect(html).toContain('<header><a class="area back" href="/account/workspaces/22">');
  expect(html).not.toContain('class="back-link"');
});
