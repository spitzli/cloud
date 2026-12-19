import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { now, sealCookie } from "../console/auth.js";
import { createOperator } from "./server.js";

const origin = "https://panel.example";
const active = "a".repeat(64), pin = "b".repeat(64);
const plan = { engine: "helm", plugins: { "<mail>": "digest" } };
const snapshot = {
  revision: 7, namedStaff: true, managed: true, active,
  plans: { [active]: plan, [pin]: { engine: "compose", runner: "eu&1", plugins: {} } },
};
const offerings = [
  { id: "1", name: "Aktuell", saasMode: true, activeRevision: 1, revisions: [{ revision: 1, plan: active }, { revision: 2, plan: pin }] },
  { id: "2", name: "<Neu>", saasMode: false, activeRevision: 3, revisions: [{ revision: 3, plan: pin }] },
];

function panel(data: object = snapshot, status = 200, basePath = "/operator", catalog = offerings) {
  const config = {
    origin, basePath, issuer: "https://auth.example", coreOrigin: "http://127.0.0.1:8090",
    clientId: "staff", scopes: "openid", bind: "127.0.0.1", port: 3001, key: randomBytes(32),
  };
  const cookie = sealCookie(config, (basePath ? "__Secure" : "__Host") + "-spitzli-operator-session",
    { accessToken: "staff", csrf: "token" }, now() + 60, basePath || "/").split(";")[0]!;
  const writes: { url: string; headers: Headers; body: unknown }[] = [];
  const app = createOperator(config, async (url, init) => {
    if (init?.method === "PUT") {
      const request = new Request(url, init);
      writes.push({ url, headers: request.headers, body: await request.json() });
      return Response.json({ error: "<private>" }, { status });
    }
    if (url.endsWith("/config")) return Response.json({ revision: 42, settings: {} }, { headers: { etag: '"42"' } });
    if (url.endsWith("/saas")) return Response.json(data, { headers: { etag: '"7"' } });
    if (url.endsWith("/offerings")) return Response.json({ offerings: catalog });
    return new Response(null, { status: 404 });
  });
  const get = async (path = "/setup") => (await app(new Request(origin + basePath + path, { headers: { cookie } }))).text();
  const post = (values: Record<string, string>, from = origin) => app(new Request(origin + basePath + "/setup", {
    method: "POST", headers: { cookie, origin: from }, body: new URLSearchParams({ csrf: "token", revision: "7", ...values }),
  }));
  return { writes, get, post, app, cookie };
}

test("setup shows the effective plan, staged pins and matching offering links in mounted confirmations", async () => {
  const { get } = panel();
  const html = await get();
  expect(html).toContain("Hilfe zu „SaaS-Plan“");
  expect(html).toContain("<dd>Verwaltet</dd>");
  expect(html).toContain("aaaaaaaaaaaa</code> · helm · Runner default");
  expect(html).toContain("Plugins: &lt;mail&gt;");
  expect(html).toContain('href="/operator/offerings#offering-1">Aktuell');
  expect(html).toContain("bbbbbbbbbbbb</code> · compose · Runner eu&amp;1");
  expect(html).toContain("Revision 2");
  expect(html).toContain("Revision 3 (aktiv)");
  expect(html).not.toContain("<Neu>");
  const confirm = html.split("<details data-confirm><summary>Plan aktivieren</summary>")[1]!.split("</details>")[0]!;
  expect(confirm).toContain("bisherige Installation");
  expect(confirm).toContain('href="/operator/offerings#offering-2">&lt;Neu&gt;');
  expect(confirm).not.toContain("#offering-1");
  expect(confirm).toContain('action="/operator/setup#saas"');
  expect(confirm).toContain('name="revision" value="7"');
  expect(confirm).toContain('name="csrf" value="token"');
  expect(confirm).toContain(`name="pin" value="${pin}"`);
  expect(html).toContain("SaaS-Modus ohne Ersatz");
  expect(await get("/offerings")).toContain('id="offering-2"');
});

test("unmanaged file fallback is not staged, and managed disable leaves activation available", async () => {
  const fallback = await panel({ ...snapshot, managed: false, plans: {}, fallbackSpec: plan }, 200, "", []).get();
  expect(fallback).toContain("Nicht verwaltet");
  expect(fallback).toContain("Runner default");
  expect(fallback).toContain("Plan deaktivieren");
  expect(fallback).not.toContain("Plan aktivieren");
  expect(fallback).toContain("Die Kundeneinrichtung nutzt die bisherige Installation");
  const disabled = await panel({ ...snapshot, active: null }, 200, "", []).get();
  expect(disabled).toContain("Kein aktiver Plan");
  expect(disabled).toContain("Keine Angebotsrevision");
  expect(disabled).toContain("Plan aktivieren");
  expect(disabled).not.toContain("Plan deaktivieren");
});

test("both changes send the displayed SaaS revision and staff bearer, then return to the card", async () => {
  const { post, writes } = panel();
  for (const response of [await post({ action: "saasActivate", pin }), await post({ action: "saasDisable" })]) {
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/operator/setup#saas");
  }
  expect(writes).toHaveLength(2);
  for (const request of writes) {
    expect(request.url).toBe("http://127.0.0.1:8090/v1/operator/saas");
    expect(request.headers.get("authorization")).toBe("Bearer staff");
    expect(request.headers.get("if-match")).toBe('"7"');
  }
  expect(writes[0]!.body).toEqual({ action: "activate", pin });
  expect(writes[1]!.body).toEqual({ action: "disable" });
});

test("invalid or stale submissions and non-staff sessions cannot write", async () => {
  const { post, writes } = panel();
  expect((await post({ action: "saasDisable", csrf: "bad" })).status).toBe(403);
  expect((await post({ action: "saasDisable" }, origin + ".other")).status).toBe(403);
  expect((await post({ action: "saasActivate", pin: "bad" })).status).toBe(400);
  expect((await post({ action: "saasActivate", pin, revision: "6" })).status).toBe(412);
  expect(writes).toHaveLength(0);
  for (const namedStaff of [false, undefined]) {
    const service = panel({ ...snapshot, namedStaff });
    expect(await service.get()).not.toContain("data-confirm");
    expect((await service.post({ action: "saasDisable" })).status).toBe(403);
    expect(service.writes).toHaveLength(0);
  }
});

test("Core failures appear inline without leaking the response body", async () => {
  for (const [status, message] of [[400, "Prüfe den Plan"], [409, "anderen Plan"], [412, "inzwischen geändert"], [503, "nicht verfügbar"]] as const) {
    const response = await panel(snapshot, status).post({ action: "saasActivate", pin });
    expect(response.status).toBe(status);
    const html = await response.text();
    expect(html).toContain('id="saas"');
    expect(html).toContain('role="alert"');
    expect(html).toContain(message);
    expect(html).not.toContain("private");
  }
});

test.each([
  { locale: "de", disable: "Plan deaktivieren", cancel: "Abbrechen", activate: "Plan aktivieren" },
  { locale: "en", disable: "Disable plan", cancel: "Cancel", activate: "Activate plan" },
])("mounted dialogs cancel and submit the confirmed plan in $locale", async ({ locale, disable, cancel, activate }) => {
  const { app, cookie, writes } = panel();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale });
    page.setDefaultTimeout(5000);
    await page.route(origin + "/**", async route => {
      const request = route.request();
      const response = await app(new Request(request.url(), {
        method: request.method(), headers: { ...request.headers(), cookie, "accept-language": locale }, body: request.postData(),
      }));
      // Playwright routes only the first URL in a redirect chain.
      // Keep the redirected GET off the network in this in-memory test.
      if (response.status === 303) return route.fulfill({ status: 204 });
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    await page.goto(origin + "/operator/setup");
    expect(await page.locator("html").getAttribute("lang")).toBe(locale);
    const dialog = page.getByRole("dialog");
    await page.getByRole("button", { name: disable }).click();
    expect(await dialog.getAttribute("data-mode")).toBe("confirm");
    await dialog.getByRole("button", { name: cancel }).click();
    expect(writes).toHaveLength(0);
    await page.getByRole("button", { name: activate }).click();
    expect(await dialog.getByRole("link").getAttribute("href")).toBe("/operator/offerings#offering-2");
    expect(await dialog.getByRole("link").textContent()).toBe("<Neu>");
    const submitted = page.waitForResponse(response => response.request().method() === "POST");
    await dialog.getByRole("button", { name: activate }).click();
    expect((await submitted).status()).toBe(204);
    expect(writes.map(item => item.body)).toEqual([{ action: "activate", pin }]);
  } finally {
    await browser.close();
  }
}, 15000);
