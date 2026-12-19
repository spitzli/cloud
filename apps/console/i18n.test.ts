import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createOperator } from "../operator/server.js";
import { identityHelp } from "../operator/identity-help.js";
import { date, deletionGrace, overview } from "./account-view.js";
import { parseBranding } from "./branding.js";
import { de } from "./de.js";
import { en } from "./en.js";
import { formatNumber, requestLocale, type MessageKey } from "./i18n.js";
import { createConsole } from "./server.js";
import { stateBadge, withShell } from "./view.js";

const origin = "https://panel.example";
const config = {
  origin, coreOrigin: "https://core.example", issuer: "https://auth.example",
  clientId: "test", scopes: "openid", bind: "127.0.0.1", port: 3001, key: randomBytes(32),
};

test("catalog keys and interpolation parameters match", () => {
  expect(Object.keys(en).sort()).toEqual(Object.keys(de).sort());
  const slots = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(de) as MessageKey[]) {
    expect(en[key].trim().length).toBeGreaterThan(0);
    expect(slots(en[key])).toEqual(slots(de[key]));
  }
});

test("explicit locale wins, auto and invalid preferences use the best supported language", () => {
  const language = (cookie: string, ranges: string) => requestLocale(new Headers({
    cookie: "other=1; spitzli-locale=" + cookie + "; last=2", "Accept-Language": ranges,
  }));
  expect(language("en", "de")).toBe("en");
  expect(language("de", "en")).toBe("de");
  expect(language("auto", "fr, de-AT;q=0.3, EN-GB;q=0.8")).toBe("en");
  expect(language("invalid", "en-US, de")).toBe("en");
  expect(language("auto", "en;q=0, fr")).toBe("de");
  expect(language("auto", "en;q=2, en;q=invalid")).toBe("de");
  expect(() => parseBranding({ productName: "Example", defaultLocale: "auto" })).toThrow();
});

test("both panels render the requested language and fall back to branding then German", async () => {
  for (const [create, german, english] of [
    [createConsole, "App öffnen", "Open app"],
    [createOperator, "Anmelden", "Sign in"],
  ] as const) {
    const handle = create(config);
    const branded = create({ ...config, branding: { productName: "Test", defaultLocale: "en" } });
    for (const [app, headers, lang, label] of [
      [handle, {}, "de", german],
      [handle, { "Accept-Language": "en-US" }, "en", english],
      [branded, { "Accept-Language": "fr" }, "en", english],
      [branded, { cookie: "spitzli-locale=de", "Accept-Language": "en" }, "de", german],
    ] as const) {
      const response = await app(new Request(origin, { headers }));
      expect(response.status).toBe(200);
      expect(response.headers.get("vary")).toBe("Cookie, Accept-Language");
      const html = await response.text();
      expect(html).toContain(`<html lang="${lang}"`);
      expect(html).toContain(`>${label}<`);
    }
  }
});

test("concurrent renders keep status, help and formatting local and preserve customer text", async () => {
  const handle = withShell({ operator: false, accounts: true, updates: false }, async () => {
    await Promise.resolve();
    const account = overview({ items: [{ id: "12345", name: "Kunden & Angebote" }] }, undefined, new URLSearchParams());
    return Response.json({
      html: await account.text(), badge: stateBadge("ready"), time: date(0),
      number: formatNumber(12345), duration: deletionGrace(7200),
      help: identityHelp({ key: "allowRegister", kind: "boolean" }),
    });
  });
  const render = async (lang: string) => (await handle(new Request(origin + "/account", {
    headers: { cookie: "spitzli-locale=" + lang },
  }))).json() as Promise<Record<string, string>>;
  const [english, german] = await Promise.all([render("en"), render("de")]);
  for (const result of [english, german]) {
    expect(result.html).toContain('href="/account/workspaces/12345">Kunden &amp; Angebote</a>');
  }
  expect(english.html).toContain("My account");
  expect(german.html).toContain("Mein Konto");
  expect(english.badge).toContain(">Ready<");
  expect(german.badge).toContain(">Bereit<");
  expect(english.time).not.toEqual(german.time);
  expect(english.number).toBe("12,345");
  expect(german.number).toBe("12.345");
  expect(english.duration).toBe("2 hours");
  expect(german.duration).toBe("2 Stunden");
  expect(english.help).toContain("Allow new users");
  expect(german.help).toContain("Erlaube neuen Benutzern");
});
