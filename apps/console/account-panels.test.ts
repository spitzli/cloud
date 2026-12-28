import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { accountNavigation, organizationLinks, organizationPanels, updateSecurity, withOrganization } from "./account-panels.js";
import { context, type Shell } from "./i18n.js";
import { settingsPage } from "./settings.js";
import { accountManagement } from "./account-management.js";
import type { ConsoleConfig } from "./auth.js";

const origin = "https://console.example.eu";
const scopes = "openid email profile urn:zitadel:iam:org:project:id:zitadel:aud";
const config: ConsoleConfig = {
  origin, coreOrigin: "http://127.0.0.1:8080", issuer: origin, clientId: "product",
  scopes, accounts: { clientId: "account", scopes }, bind: "127.0.0.1", port: 3000,
  key: randomBytes(32), customerBilling: { origin: "http://127.0.0.1:8792", tokenFile: "unused" },
};
const organization = { id: "9223372036854775807", name: "Team", slug: "team", role: "owner" };
const path = "/account/organizations/" + organization.id;
const shell: Shell = {
  path, icons: "", theme: "system", operator: false, accounts: true, updates: false, locale: "en",
};

test("organization panels use the same permission predicate for contextual links and navigation", async () => {
  const panels = organizationPanels(config);
  expect(organizationPanels({})).toHaveLength(0);
  expect(organizationLinks(panels, { ...organization, role: "admin" })).toEqual([]);
  expect(organizationLinks(panels, { ...organization, id: "9223372036854775808" })).toEqual([]);
  expect(organizationLinks(panels, organization)[0]?.href).toBe(path + "/billing");
  await context.run(shell, async () => {
    expect(accountNavigation(config, path)).toEqual([]);
    await Promise.all(["owner", "admin", "member"].map(role => withOrganization({ ...organization, role }, async () => {
      await Promise.resolve();
      expect(accountNavigation(config, path)).toEqual(role === "owner" ? [[path + "/billing", "usage", "Billing"]] : []);
      expect(accountNavigation(config, path + "0")).toEqual([]);
      expect(accountNavigation({ ...config, customerBilling: undefined }, path)).toEqual([]);
    })));
    expect(accountNavigation(config, path)).toEqual([]);
  });
  context.run({ ...shell, locale: "de", organizationOwner: organization.id }, () => {
    expect(accountNavigation(config, path)[0]?.[2]).toBe("Abrechnung");
  });
  context.run({ ...shell, operator: true, organizationOwner: organization.id }, () => {
    expect(accountNavigation(config, path)).toEqual([]);
  });
});

test("a mismatched organization returned by Core cannot reach billing on a read or a write", async () => {
  const url = new URL(path + "/billing", origin);
  let providerCalls = 0;
  let coreCalls = 0;
  const core = (target: string) => {
    expect(target).toBe("/v1/account/organizations/" + organization.id);
    coreCalls++;
    return Promise.resolve(Response.json({ ...organization, id: "1" }));
  };
  const submit = (request: Request) => accountManagement(request, url, origin, core,
    () => new Response(null, { status: 401 }), config.customerBilling, () => {
      providerCalls++;
      return Promise.resolve(Response.json({}));
    });
  expect((await submit(new Request(url))).status).toBe(403);
  expect((await submit(new Request(url, { method: "POST", headers: { origin }, body: new URLSearchParams("action=portal") }))).status).toBe(403);
  expect((await submit(new Request(url, { method: "POST", headers: { origin: "https://foreign.example" }, body: new URLSearchParams() }))).status).toBe(403);
  expect(coreCalls).toBe(2);
  expect(providerCalls).toBe(0);
});

test("personal settings and staff settings reject each other's route before contacting the issuer", async () => {
  let calls = 0;
  const fetcher = () => { calls++; return Promise.resolve(Response.json({})); };
  for (const [route, session] of [
    ["/account/settings", { accessToken: "staff", csrf: "fixture" }],
    ["/settings", { accessToken: "account" }],
  ] as const) {
    expect((await settingsPage(new Request(origin + route), config, fetcher, session)).status).toBe(403);
    expect((await updateSecurity(config, session, fetcher, route, new FormData())).status).toBe(403);
  }
  expect(calls).toBe(0);
});

test("organization detail pages link the owner panel only after a fresh scoped Core read", async () => {
  const { createConsole } = await import("./server.js");
  const { now, sealCookie } = await import("./auth.js");
  const cookie = sealCookie(config, "__Host-spitzli-account-session", { accessToken: "account" }, now() + 120).split(";")[0]!;
  let role = "owner";
  const app = createConsole(config, (endpoint, init) => {
    const target = config.coreOrigin + "/v1" + path;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account");
    if (endpoint === target) return Promise.resolve(Response.json({ ...organization, role }));
    if ([target + "/workspaces", target + "/members", target + "/invitations"].includes(endpoint)) {
      return Promise.resolve(Response.json({ items: [] }));
    }
    throw new Error("Unexpected request");
  });
  const read = async () => {
    const response = await app(new Request(origin + path, { headers: { cookie, "accept-language": "de" } }));
    expect(response.status).toBe(200);
    return response.text();
  };
  const authorized = await read();
  expect(authorized).toContain(`class="sz-nav-item" href="${path}/billing"`);
  expect(authorized).toContain("Abrechnung");
  const submenu = authorized.match(/<details class="nav-group" data-nav-group="account\.organization" open(?:="")?>([\s\S]*?)<\/details>/)?.[1];
  expect(submenu).toContain(`href="${path}" aria-current="page"`);
  expect(submenu).toContain(`href="${path}/billing"`);
  expect(submenu).toContain(`href="${path}/instances"`);
  role = "admin";
  expect(await read()).not.toContain(path + "/billing");
  role = "member";
  expect(await read()).not.toContain(path + "/billing");
});
