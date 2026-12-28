import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, now, sealCookie, type Fetch } from "../console/auth.js";
import { chromium } from "playwright";
import { createOperator } from "./server.js";
import { stripePath, stripeCallback } from "./stripe.js";

const origin = "https://staff.example", coreOrigin = "http://127.0.0.1:8090", plugin = "http://127.0.0.1:8099";
const state = "a".repeat(64), browser = "b".repeat(64);
const sampleConfiguration = {
  revision: 3, account:"acct_123", credentials:"default", customers:{"10001":"cus_customer"}, offers:[],
  connect:{client_id:"ca_fixture",redirect_uri:origin+"/operator/plugins/stripe/connect/oauth/callback"},
  catalog:null, portal_return_url:"https://shop.example/account",portal_configuration:null,
};
function fixture(basePath: string) {
  const dir = mkdtempSync(join(tmpdir(), "stripe-operator-"));
  const file = join(dir, "config.json"), token = randomBytes(32).toString("hex");
  writeFileSync(join(dir, "token"), token, { mode: 0o600 });
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  function load(stripePlugin?: unknown) {
    writeFileSync(file, JSON.stringify({ origin, coreOrigin, basePath, issuer: origin, clientId: "staff",
      scopes: "openid", sessionKeyFile: "key", stripePlugin }));
    return loadConfig(file);
  }
  const config = load({ origin: plugin, tokenFile: "token" });
  const session = (csrf = "session-1") => sealCookie(config, (basePath ? "__Secure-" : "__Host-") + "spitzli-operator-session",
    { csrf, accessToken: "staff" }, now() + 60, basePath || "/").split(";")[0]!;
  const calls: Request[] = [];
  const control = { setupOnly:false, configuration:false, unexpected:false, catalog: false, connect: true, productStatus: 200, namedStaff: true, connected: false, conflict: false, destination: "https://connect.stripe.com",
    callback: origin + basePath + stripeCallback, cancel: false };
  const fetcher: Fetch = async (url, init) => {
    const req = new Request(url, init);
    if (url === coreOrigin + "/v1/operator/saas") return Response.json({ namedStaff: control.namedStaff });
    if (url === coreOrigin + "/v1/operator/plugins") return Response.json({ items: [] });
    calls.push(req);
    const path = new URL(url).pathname;
    if (path === "/billing/status" && control.setupOnly) return Response.json({configured:false,environment:"test",authorized:false});
    if (path === "/billing/status") return Response.json({
      ...(control.configuration ? {credential_sets:{default:{account:"acct_123",connected:true}}} : {}),
      environment: "test", account: "acct_123", authorized: control.connected, catalog_enabled: control.catalog, connect: control.connect, offers: [], customer_count: 7,
      settings: { checkout_enabled: true, portal_enabled: false, revision: 3 },
    });
    if (path === "/billing/describe") return Response.json({version:1,environment:"test",
      actions:{configuration_replace:{properties:Object.fromEntries(Object.keys(sampleConfiguration).map(k=>[k,{}]))}}});
    if (path === "/billing/configuration") {
      if (req.method === "GET") return Response.json({...sampleConfiguration,
        ...(control.unexpected ? {api_key:"sk_test_never_display"} : {})});
      if (req.method === "PUT") {
        if (control.conflict) return Response.json({diagnostic:"sk_test_never_display"},{status:409});
        return Response.json({...await req.clone().json() as object,revision:4});
      }
      throw new Error("Unexpected request method");
    }
    if (path === "/billing/products") {
      const row = { id: "prod_123", name: "<Coffee>", unit_amount: 1299, tax_code: "txcd_12345678", sale_mode: "direct",
        checkout_ui: "elements", currency: "eur", stripe_price: "price_123", revision: 1 };
      if (req.method === "GET") return Response.json({ products: [row] });
      if (!control.productStatus) throw new Error("private diagnostic");
      if (control.productStatus !== 200) return new Response("private diagnostic", { status: control.productStatus });
      return Response.json({ ...row, ...(await req.clone().json() as object) });
    }
    if (path === "/billing/connect") {
      const query = new URLSearchParams({ redirect_uri: control.callback, state, scope: "read_write", response_type: "code", client_id: "ca_1" });
      return Response.json({ url: control.destination + "/oauth/authorize?" + query }, {
        headers: { "Set-Cookie": "stripe_connect_browser=" + browser + "; Path=/oauth/callback; HttpOnly; SameSite=Lax" },
      });
    }
    if (path === "/oauth/callback") return new Response("private body", { status: control.cancel ? 403 : 200 });
    return new Response(null, { status: control.conflict ? 409 : 204 });
  };
  const app = createOperator(config, fetcher);
  const get = (path: string, cookie = session(), locale = "de") =>
    app(new Request(origin + basePath + path, { headers: { cookie, "accept-language": locale } }));
  const post = (body: string, from = origin, csrf = "session-1") =>
    app(new Request(origin + basePath + stripePath, { method: "POST",
      headers: { cookie: session(), origin: from }, body: new URLSearchParams("csrf=" + csrf + "&" + body) }));
  return { app, calls, control, load, get, post, session, token, fetcher, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

for (const base of ["", "/operator"]) {
  test("Stripe operator authorization, settings and revocation at " + (base || "/"), async () => {
    const f = fixture(base);
    try {
      expect((await f.get(stripePath, "")).status).toBe(303);
      expect((await f.post("action=connect", "https://other.example")).status).toBe(403);
      expect((await f.post("action=connect", origin, "wrong")).status).toBe(403);
      expect((await f.post("action=disconnect")).status).toBe(400);
      expect((await f.post("action=settings&revision=bad")).status).toBe(400);
      f.control.namedStaff = false;
      expect((await f.get(stripePath)).status).toBe(403);
      expect((await f.post("action=connect")).status).toBe(403);
      expect(f.calls).toHaveLength(0);
      f.control.namedStaff = true;
      expect(await (await f.get("/plugins")).text()).toContain(`href="${base + stripePath}"`);
      const html = await (await f.get(stripePath)).text();
      expect(html).toContain("Stripe verbinden");
      expect(html).toContain(`action="${base + stripePath}"`);
      expect(html).toContain('name="checkout" value="on" checked');
      expect(html).not.toContain(f.token);
      expect(html).not.toContain("Bearer");
      const save = await f.post("action=settings&revision=3&portal=on");
      expect(save.headers.get("location")).toBe(base + stripePath + "?notice=saved");
      expect(await f.calls.at(-1)!.json()).toEqual({ revision: 3, checkout_enabled: false, portal_enabled: true });
      f.control.conflict = true;
      expect((await f.post("action=settings&revision=3")).headers.get("location")).toBe(base + stripePath + "?notice=conflict");
      f.control.connected = true;
      f.control.conflict = false;
      expect(await (await f.get(stripePath, f.session(), "en")).text()).toContain("Revoke access");
      expect((await f.post("action=disconnect&confirm=revoke")).headers.get("location")).toBe(base + stripePath);
      expect(f.calls.at(-1)!.url).toBe(plugin + "/billing/disconnect");
      for (const call of f.calls) {
        expect(call.redirect).toBe("error");
        expect(call.headers.get("authorization")).toBe("Bearer " + f.token);
        expect(call.headers.has("cookie")).toBeFalse();
      }
    } finally { f.cleanup(); }
  });

  test("Stripe callback is scoped to the same operator session at " + (base || "/"), async () => {
    const f = fixture(base);
    try {
      const connect = await f.post("action=connect");
      const cookie = connect.headers.get("set-cookie")!;
      expect(cookie).toContain(`Path=${base + stripeCallback}; Secure; HttpOnly; SameSite=Lax`);
      expect(cookie).not.toContain(browser);
      const html = await connect.text();
      expect(html).toContain("https://connect.stripe.com/oauth/authorize?");
      expect(html).not.toContain(f.token);
      const pair = "; " + cookie.split(";")[0]!;
      const url = stripeCallback + "?code=ac_mock&state=" + state;
      for (const [path, cookies] of [[url, f.session()], [url, f.session("other") + pair],
        [url + "&state=extra", f.session() + pair], [url + "&error=denied", f.session() + pair]] as const) {
        expect((await f.get(path, cookies)).headers.get("location")).toBe(base + stripePath + "?notice=failed");
      }
      expect(f.calls).toHaveLength(1);
      const result = await f.get(url + "&ignored=sensitive", f.session() + pair);
      expect(result.headers.get("location")).toBe(base + stripePath);
      expect(result.headers.get("set-cookie")).toContain("Max-Age=0");
      expect(result.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await result.text()).toBe("");
      const callback = f.calls[1]!;
      expect(callback.url).toBe(plugin + "/oauth/callback?state=" + state + "&code=ac_mock");
      expect(callback.headers.get("cookie")).toBe("stripe_connect_browser=" + browser);
      expect(callback.headers.has("authorization")).toBeFalse();
      f.control.cancel = true;
      const denied = await f.get(stripeCallback + "?error=access_denied&state=" + state, f.session() + pair);
      expect(denied.headers.get("location")).toBe(base + stripePath + "?notice=failed");
      f.control.callback = "https://other.example" + stripeCallback;
      expect((await f.post("action=connect")).status).toBe(503);
      f.control.callback = origin + base + stripeCallback;
      f.control.destination = "https://connect.stripe.com.invalid";
      expect((await f.post("action=connect")).status).toBe(503);
    } finally { f.cleanup(); }
  });
}

test("Stripe routes require explicit loopback configuration", async () => {
  const f = fixture("");
  try {
    for (const url of ["https://example.com", "http://localhost", "http://127.0.0.1/path", "http://user@127.0.0.1"]) {
      expect(() => f.load({ origin: url, tokenFile: "token" })).toThrow();
    }
    const root = createOperator(f.load(), f.fetcher);
    expect((await root(new Request(origin + stripePath))).status).toBe(404);
  } finally { f.cleanup(); }
});

const draft = { action: "product", attempt_key: "c".repeat(32), name: "  Test  ", amount: "12,99",
  tax_code: "txcd_12345678", sale_mode: "direct", checkout_ui: "elements" };
const submit = (values: Partial<typeof draft> = {}) => new URLSearchParams({ ...draft, ...values }).toString();

test("Stripe catalog follows backend capability, connection and combination constraints", async () => {
  const f = fixture("");
  try {
    expect(await (await f.get(stripePath)).text()).not.toContain('name="attempt_key"');
    expect((await f.post(submit())).status).toBe(403);
    expect(f.calls.every(r => r.url === plugin + "/billing/status")).toBeTrue();
    f.control.catalog = true;
    expect((await f.post(submit())).status).toBe(403);
    f.control.connected = true;
    const html = await (await f.get(stripePath)).text();
    expect(html).toContain("&lt;Coffee&gt;");
    expect(html).not.toContain("<Coffee>");
    expect(html).not.toContain('value="managed_payments"');
    expect(html).toContain("12,99");
    expect((await f.post(submit({ sale_mode: "managed_payments", checkout_ui: "hosted" }))).status).toBe(422);
    f.control.connect = false;
    expect((await f.post(submit({ sale_mode: "managed_payments" }))).status).toBe(422);
    for (const amount of ["0,49", "1000000", "1.999", "1e2", "1 000", "-10", "9,99.00"]) {
      expect((await f.post(submit({ amount }))).status).toBe(400);
    }
    for (const invalid of [{ name: "a".repeat(101) }, { name: "a\tb" }, { name: "   " }, { tax_code: "txcd_123" },
      { checkout_ui: "other" }, { sale_mode: "unspecified" }, { attempt_key: "x" }]) {
      expect((await f.post(submit(invalid))).status).toBe(400);
    }
    expect((await f.post(submit() + "&amount=999")).status).toBe(400);
    expect(f.calls.filter(r => r.method === "POST")).toHaveLength(0);
    for (const [amount, cents] of [["0.50", 50], ["999999,99", 99999999], ["1.1", 110], ["120", 12000]] as const) {
      expect((await f.post(submit({ amount }))).status).toBe(303);
      expect(await f.calls.at(-1)!.json()).toEqual({ name: "Test", unit_amount: cents, attempt_key: draft.attempt_key,
        tax_code: draft.tax_code, sale_mode: "direct", checkout_ui: "elements" });
    }
  } finally { f.cleanup(); }
});

test("Stripe product creation reports conflicts and preserves the same attempt across ambiguous responses", async () => {
  const f = fixture("/operator");
  try {
    Object.assign(f.control, { catalog: true, connected: true });
    for (const status of [409, 422, 503, 0]) {
      f.control.productStatus = status;
      const response = await f.post(submit());
      expect(response.status).toBe(status || 503);
      const html = await response.text();
      expect(html).not.toContain("private diagnostic");
      if (status === 409) expect(html).not.toContain("attempt_key");
      else expect(html).toContain(`name="attempt_key" value="${draft.attempt_key}"`);
      if (status === 503 || !status) expect(html).toContain("Retry this request");
    }
  } finally { f.cleanup(); }
});

test.each([
  { locale: "de", create: "Produkt anlegen", retry: "Denselben Auftrag wiederholen", amount: "29,95", mode: "direct", ui: "elements" },
  { locale: "en", create: "Create product", retry: "Retry this request", amount: "29.95", mode: "managed_payments", ui: "hosted" },
])("mounted Stripe product dialog and retry in $locale", async ({ locale, create, retry, amount, mode, ui }) => {
  const f = fixture("/operator");
  Object.assign(f.control, { catalog: true, connected: true, connect: false, productStatus: 503 });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale });
    page.setDefaultTimeout(5000);
    await page.route("**/*", async route => {
      const req = route.request();
      if (new URL(req.url()).origin !== origin) return route.abort();
      const res = await f.app(new Request(req.url(), { method: req.method(), body: req.postData(),
        headers: { ...req.headers(), cookie: f.session(), "accept-language": locale } }));
      if (res.status === 303) {
        expect(res.headers.get("location")).toBe("/operator" + stripePath + "?notice=created#products");
        return route.fulfill({ status: 204 });
      }
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    await page.goto(origin + "/operator" + stripePath);
    await page.getByRole("button", { name: create }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('[name="name"]').fill("Team & Pro");
    await dialog.locator('[name="amount"]').fill(amount);
    await dialog.locator('[name="tax_code"]').fill(draft.tax_code);
    await dialog.locator('[name="sale_mode"]').selectOption(mode);
    await dialog.locator('[name="checkout_ui"]').selectOption(ui);
    const attempt = await dialog.locator('[name="attempt_key"]').inputValue();
    expect(attempt).toMatch(/^[a-f0-9]{32}$/);
    await dialog.getByRole("button", { name: create }).click();
    f.control.productStatus = 200;
    const submitted = page.waitForResponse(r => r.request().method() === "POST");
    await page.getByRole("button", { name: retry }).click();
    expect((await submitted).status()).toBe(204);
    const writes = f.calls.filter(r => r.method === "POST");
    expect(writes).toHaveLength(2);
    for (const req of writes) {
      expect(req.url).toBe(plugin + "/billing/products");
      expect(await req.json()).toEqual({ name: "Team & Pro", unit_amount: 2995, attempt_key: attempt, tax_code: draft.tax_code,
        sale_mode: mode, checkout_ui: ui });
    }
  } finally { await browser.close(); f.cleanup(); }
}, 15000);

test("Stripe defaults to English and honors German preferences on the same operator", async () => {
  const f = fixture("/operator");
  try {
    Object.assign(f.control, { catalog: true, connected: true });
    for (const [cookie, ranges, lang, label] of [
      ["", "", "en", "Create product"],
      ["", "es-MX,fr", "en", "Create product"],
      ["", "de-AT", "de", "Produkt anlegen"],
      ["de", "en", "de", "Produkt anlegen"],
      ["en", "de", "en", "Create product"],
    ]) {
      const response = await f.app(new Request(origin + "/operator" + stripePath, {
        headers: { cookie: f.session() + "; spitzli-locale=" + cookie, "accept-language": ranges ?? "" }
      }));
      const html = await response.text();
      expect(html).toContain('<html lang="' + lang + '"');
      expect(html).toContain(label!);
      expect(html).toContain("&lt;Coffee&gt;");
    }
  } finally { f.cleanup(); }
});

test("Stripe configuration is revision-bound, confirmed, localized and limited to the public schema", async () => {
  const f = fixture("/operator");
  try {
    f.control.configuration = true;
    const html = await (await f.get(stripePath)).text();
    expect(html).toContain("Konfiguration als JSON");
    expect(html).toContain("cus_customer");
    expect(html).not.toContain(f.token);
    expect(await (await f.get(stripePath, f.session(), "en")).text()).toContain("Save configuration");
    const save = (next: object, confirm="configuration", revision="3") => f.post(new URLSearchParams({
      action:"configuration", revision, confirm, configuration:JSON.stringify(next),
    }).toString());
    const next = {...sampleConfiguration, customers:{"10002":"cus_other"}};
    expect((await save(next,"")).status).toBe(400);
    expect((await save(next,"configuration","2")).status).toBe(409);
    for (const data of [{...next, api_key_file:"/invalid"}, {...next, credentials:"unknown"},
      {...next, portal_return_url:"https://billing.stripe.com/p/session/private"},
      {...next, connect:{...next.connect,client_secret:"sk_test_never_display"}}]) {
      const bad = await save(data);
      expect(bad.status).toBe(422);
      expect(await bad.text()).not.toContain("sk_test_never_display");
    }
    expect(f.calls.filter(r=>r.method==="PUT")).toHaveLength(0);
    const ok=await save(next);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/operator"+stripePath);
    expect(f.calls.at(-1)!.method).toBe("PUT");
    expect(await f.calls.at(-1)!.json()).toEqual(next);
    f.control.conflict=true;
    const conflict = await save(next);
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).not.toContain("sk_test_never_display");
    f.control.unexpected=true;
    const hidden=await (await f.get(stripePath)).text();
    expect(hidden).not.toContain("sk_test_never_display");
    expect(hidden).not.toContain('name="configuration"');
  } finally { f.cleanup(); }
});

test("Stripe setup without credentials shows the correct callback and no payment actions", async()=>{
  const f=fixture("/operator");
  try{
    f.control.setupOnly=true;
    const en=await (await f.get(stripePath,f.session(),"en")).text();
    expect(en).toContain("Test payments are off");
    expect(en).toContain(origin+"/operator"+stripeCallback);
    expect(en).not.toContain('name="action" value="connect"');
    expect(en).not.toContain(f.token);
    const de=await (await f.get(stripePath,f.session(),"de")).text();
    expect(de).toContain("Einrichtung erforderlich");
  }finally{f.cleanup()}
});
