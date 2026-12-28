import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import type { ConsoleConfig } from "../console/auth.js";
import { context, type Locale } from "../console/i18n.js";
import { copyScript, page, withShell } from "../console/view.js";
import { directory, directoryScript } from "./directory.js";
import type { Installation } from "./plugin-client.js";

const origin = "https://operator.example.eu";
const config: ConsoleConfig = {
  origin, issuer: origin, coreOrigin: "http://127.0.0.1:8090", clientId: "operator",
  scopes: "openid", port: 3002, bind: "127.0.0.1", key: randomBytes(32),
  managedServices: ["cloudflare", "hetzner"], billingInstallation: "123",
};
function installed(id: string, plugin: string, state: Installation["state"]): Installation {
  return {
    id, plugin, title: "Backups <private>", state, scope: { kind: "project", id: "9223372036854775807" },
    version: "0.1.0", revision: 3, digest: "a".repeat(64), settingsSchema: {},
    settings: { name: "unpublished-value" }, secretSlots: ["token"], secretAliases: ["private-alias"],
    secrets: { token: "private-alias" }, requirements: [], permissions: [], grants: [],
    actions: [], releases: [], dependencies: {},
    ui: { domain: plugin, translations: { de: { "Backups <private>": "Sicherungen <privat>" } } },
  };
}

function localized(locale: Locale, items?: Installation[]) {
  return context.run({
    locale, path: "/plugins", icons: "", theme: "system", operator: true, accounts: false, updates: false,
  }, () => directory(config, items));
}

test("source entries are separate from approved lifecycle controls", () => {
  const unknown = localized("en");
  expect(unknown).toContain("Installation status unknown");
  expect(unknown).not.toContain("No approved installation");
  const html = localized("en", []);
  expect(html).toContain("No approved installation");
  expect(html).not.toContain("/plugins/control/");
  expect(html).not.toContain("<form");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("https://github.com/cloud-plugin/rancher");
  for (const id of ["postgres", "neon", "mail-relay", "object-storage", "github-repository", "kubernetes"]) {
    expect(html).toContain(`href="https://github.com/cloud-plugin/${id}"`);
  }
  expect(html).toContain('href="https://github.com/spitzli/cloud-plugin-managed-cms"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain("New database orders are disabled.");
  expect(localized("de", [])).toContain("Plugin-Verzeichnis");
});

test("authorized installations match exact IDs, retain scope and use state-specific controls", () => {
  const items = [
    installed("9007199254740994", "neon", "active"),
    installed("9007199254740995", "neon", "disabled"),
    installed("9007199254740996", "mail", "available"),
    installed("9007199254740997", "r2", "uninstalled"),
    installed("9007199254740998", "custom.archive", "active"),
    installed('999" onclick="bad', "ignored", "active"),
  ];
  const html = localized("en", items);
  expect(html).toContain('href="/plugins/control/9007199254740994?tab=actions"');
  expect(html).toContain('href="/plugins/control/9007199254740995?tab=configuration"');
  expect(html).toContain('href="/plugins/control/9007199254740996">Review installation');
  expect(html).toContain('href="/plugins/control/9007199254740997">Overview');
  expect(html).toContain("Backups &lt;private&gt;");
  expect(localized("de", items)).toContain("Sicherungen &lt;privat&gt;");
  expect(html).toContain("9223372036854775807");
  for (const text of ["private-alias", "unpublished-value", "onclick", "<private>", "ignored"]) {
    expect(html).not.toContain(text);
  }
});

test("operator directory stays collapsed and filters locally by category, name and setup on mobile", async () => {
  const browser = await chromium.launch();
  try {
    const app = withShell({ operator: true, accounts: false, updates: false }, request => {
      if (new URL(request.url).pathname === "/copy.js") {
        return Promise.resolve(new Response(copyScript + directoryScript, {headers: {"content-type": "text/javascript"}}));
      }
      return Promise.resolve(page("Plugins", directory(config, [])));
    });
    const tab = await browser.newPage({ viewport: { width: 390, height: 900 }, locale: "de" });
    tab.setDefaultTimeout(5000);
    const external: string[] = [];
    await tab.route("**/*", async intercept => {
      const url = new URL(intercept.request().url());
      if (url.origin !== origin) {
        external.push(url.origin);
        return intercept.abort();
      }
      const result = await app(new Request(url, {headers: {"accept-language":"de"}}));
      return intercept.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer()) });
    });
    await tab.goto(origin + "/plugins");
    expect(await tab.locator("[data-plugin-directory]").getAttribute("open")).toBeNull();
    await tab.locator("[data-plugin-directory] > summary").press("Enter");
    expect(await tab.locator("[data-directory-entry] a[referrerpolicy=no-referrer]").count()).toBe(4);
    const search = tab.getByRole("searchbox", {name: "Plugins suchen"});
    const visible = tab.locator("[data-directory-entry]:visible");
    await search.fill("datenbanken neon");
    expect(await visible.count()).toBe(1);
    expect(await visible.first().innerText()).toContain("Neon");
    await search.fill("RANCHER");
    expect(await visible.count()).toBe(1);
    expect(await visible.first().innerText()).toContain("Rancher Fleet");
    await search.fill("no-match-867");
    expect(await visible.count()).toBe(0);
    expect(await tab.getByText("Keine passenden Plugins.").isVisible()).toBeTrue();
    await search.fill("");
    expect(await visible.count()).toBeGreaterThan(15);
    expect(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
    expect(external).toEqual([]);
  } finally { await browser.close(); }
}, 15000);

test("the mounted operator directory reuses the authenticated discovery read and respects revocation", async () => {
  const { createOperator } = await import("./server.js");
  const { now, sealCookie } = await import("../console/auth.js");
  const scoped = { ...config, basePath: "/operator", billingInstallation: undefined };
  let granted = true;
  let catalogCalls = 0;
  const app = createOperator(scoped, (url, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    if (url === config.coreOrigin + "/v1/operator/plugins") return Promise.resolve(Response.json({items: [], controlPlane: true}));
    if (url === config.coreOrigin + "/v1/operator/plugin-control/catalog") {
      catalogCalls++;
      return Promise.resolve(granted ? Response.json({ items: [installed("9007199254740999", "neon", "disabled")] })
        : new Response(null, {status: 403}));
    }
    throw new Error("Unexpected request");
  });
  const cookie = sealCookie(config, "__Secure-spitzli-operator-session", {accessToken: "fixture", csrf:"fixture"},
    now() + 120, "/operator").split(";")[0]!;
  const read = async () => (await app(new Request(origin + "/operator/plugins", { headers: {cookie, "accept-language": "en"} }))).text();
  const html = await read();
  expect(html).toContain('href="/operator/plugins/control/9007199254740999?tab=configuration"');
  expect(html).not.toContain("private-alias");
  expect(catalogCalls).toBe(1);
  granted = false;
  const denied = await read();
  expect(denied).not.toContain("9007199254740999");
  expect(denied).toContain("Installation status unknown");
  expect(catalogCalls).toBe(2);
});
