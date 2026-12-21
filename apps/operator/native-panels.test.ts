import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { context, type Locale } from "../console/i18n.js";
import { billingPath } from "./billing.js";
import { nativeInventory, nativeNavigation, nativePanel } from "./native-panels.js";
import { stripeCallback, stripePath } from "./stripe.js";

const base: ConsoleConfig = {
  origin: "https://staff.example", issuer: "https://id.example", coreOrigin: "http://127.0.0.1:8090",
  clientId: "operator", scopes: "openid", bind: "127.0.0.1", port: 3002, key: randomBytes(32),
};
const full: ConsoleConfig = {
  ...base, managedServices: ["zitadel"], billingInstallation: "123",
  stripePlugin: { origin: "http://127.0.0.1:8790", tokenFile: "/nonexistent/stripe-operator" },
};
function localized<T>(locale: Locale, action: () => T) {
  return context.run({
    locale, path: "/plugins", icons: "", theme: "system", operator: true, accounts: false, updates: false,
  }, action);
}

test("the native adapter boundary keeps callbacks out of navigation and limits step-up proofs", () => {
  expect(nativePanel(base, "/identity")?.kind).toBe("selfValidated");
  expect(nativePanel(base, billingPath)?.kind).toBe("form");
  expect(nativePanel(base, stripePath)).toBeUndefined();
  expect(nativePanel(base, stripeCallback)).toBeUndefined();
  expect(nativePanel(full, stripeCallback)).toBe(nativePanel(full, stripePath));
  for (const path of [billingPath + "/", stripePath + "/other", "/plugins/control/123", "/account/settings"]) {
    expect(nativePanel(full, path)).toBeUndefined();
  }
  expect(nativeNavigation(base).map(([path]) => path)).toEqual(["/identity"]);
  const paths = nativeNavigation(full).map(([path]) => path);
  expect(paths).toEqual(["/identity", billingPath, stripePath]);
  expect(paths.filter(path => {
    const panel = nativePanel(full, path);
    return panel?.kind === "form" && panel.stepUp;
  })).toEqual([billingPath]);
});

test("native metadata resolves per request and status failures remain local to the row", async () => {
  const calls: string[] = [];
  const fetcher: Fetch = (url, init) => {
    calls.push(url);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer staff");
    expect(init?.redirect).toBe("error");
    return Promise.resolve(Response.json({policy:{enabled:true}}));
  };
  await Promise.all((["en", "de"] as const).map(locale => localized(locale, async () => {
    const rows = await nativeInventory(full, fetcher, "staff");
    const links = nativeNavigation(full);
    expect(rows.map(item => item.path)).toEqual(links.map(([path]) => path));
    expect(links.map(([, , label]) => label)).toEqual(locale === "en" ?
      ["Identity", "Billing", "Stripe"] : ["Identität", "Abrechnung", "Stripe"]);
    expect(rows[1]?.title).toBe(links[1]?.[2]);
    expect(rows[1]?.status).toBeTruthy();
    expect(rows[2]?.status).not.toBe(rows[1]?.status);
    expect(JSON.stringify(rows)).not.toContain("stripe-operator");
  })));
  expect(calls).toEqual(Array<string>(2).fill(base.coreOrigin + "/v1/operator/billing/policy"));
  expect((await nativeInventory(base, fetcher, "staff")).map(item => item.path)).toEqual([billingPath]);
  expect(calls).toHaveLength(2);
});
