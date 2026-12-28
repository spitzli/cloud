import { chromium } from "playwright";
import { page, withShell } from "../console/view.js";
import { expect, test } from "bun:test";
import { context } from "../console/i18n.js";
import { catalogHelp, setupHelp } from "./setup-help.js";

test("provider setup links are HTTPS and suppress opener and referrer", () => {
  for (const field of ["cloudflare", "zone", "hetzner", "key", "connect", "webhook", "bootstrap"] as const) {
    const html = setupHelp(field);
    expect(html).toContain(`id="help-${field}"`);
    const links = html.match(/<a [^>]+>/g) ?? [];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).toContain('href="https://');
      expect(link).toContain('target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"');
    }
  }
});

test("setup guidance defaults to English and follows the operator locale", () => {
  expect(setupHelp("cloudflare")).toContain("Create a Cloudflare token");
  context.run({
    locale: "de", path: "/plugins", icons: "", theme: "system", operator: true, accounts: false, updates: false,
  }, () => {
    expect(setupHelp("cloudflare")).toContain("Cloudflare-Token erstellen");
    expect(setupHelp("webhook")).toContain("Webhook einrichten");
    expect(setupHelp("hetzner")).toContain("Projekttoken erstellen");
  });
});

test("only known plugin IDs receive credential guides", () => {
  expect(catalogHelp("https://example.invalid")).toBe("");
  expect(catalogHelp("constructor")).toBe("");
  expect(catalogHelp("r2")).toContain("/r2/api/tokens/");
  expect(catalogHelp("neon")).toContain("neon.com/docs/manage/api-keys");
  expect(catalogHelp("github-repository")).toContain("docs.github.com/");
});

test("server and bootstrap guides fit narrow operator forms without external requests", async () => {
  const browser = await chromium.launch();
  try {
    const app = withShell({ operator: true, accounts: false, updates: false }, () =>
      Promise.resolve(page("Providers", `<form><fieldset>${setupHelp("hetzner")}${setupHelp("bootstrap")}</fieldset></form>`)));
    for (const locale of ["en", "de"]) {
      const tab = await browser.newPage({locale});
      const external: string[] = [];
      await tab.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.origin !== "https://operator.example.eu") {
          external.push(url.origin);
          return route.abort();
        }
        const response = await app(new Request(url, {headers: {"accept-language": locale}}));
        return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
      });
      await tab.goto("https://operator.example.eu/plugins/hetzner/settings");
      for (const width of [390, 1440]) {
        await tab.setViewportSize({width, height: 900});
        expect(await tab.locator("#help-hetzner a:visible, #help-bootstrap a:visible").count()).toBe(4);
        expect(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
      }
      expect(external).toEqual([]);
      await tab.close();
    }
  } finally {
    await browser.close();
  }
});
