import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, now, sealCookie, type ConsoleConfig } from "../console/auth.js";
import { createConsole } from "../console/server.js";
import { createOperator } from "./server.js";

const origin = "https://console.example.eu";
const issuer = "https://auth.example.eu";
const config: ConsoleConfig = {
  origin, issuer, coreOrigin: "http://127.0.0.1:8090", clientId: "staff", scopes: "openid",
  bind: "127.0.0.1", port: 3001, key: randomBytes(32),
};
const mounted = { ...config, basePath: "/operator" };
const request = (path: string, cookie = "") => new Request(origin + path, { headers: { cookie } });
const pair = (cookie: string) => cookie.split(";")[0]!;
const attributes = "; Path=/operator; Secure; HttpOnly; SameSite=Lax; Max-Age=";

function expectHelpLinks(html: string, count: number) {
  const ids = [...html.matchAll(/<button type="button" aria-describedby="(help-[^"]+)"/g)].map(match => match[1]);
  expect(ids).toHaveLength(count);
  expect(new Set(ids).size).toBe(count);
  for (const id of ids) expect(html).toContain(`id="${id}" role="tooltip" popover="manual"`);
}

test("operator configuration accepts one optional path segment and preserves the root deployment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "operator-"));
  try {
    writeFileSync(join(dir, "key"), config.key.toString("hex"), { mode: 0o600 });
    const load = (basePath?: unknown) => {
      const file = join(dir, "operator.json");
      writeFileSync(file, JSON.stringify({ ...config, key: undefined, sessionKeyFile: "key", basePath }));
      return loadConfig(file);
    };
    for (const invalid of [null, 1, [], "/", "ops", "/A", "/a_b", "/ops/", "//ops", "/a/b", "/a?b", "/.."]) {
      expect(() => load(invalid)).toThrow("basePath");
    }
    expect(load("/ops-2").basePath).toBe("/ops-2");
    const root = createOperator(load());
    const empty = createOperator(load(""));
    expect(await (await empty(request("/"))).text()).toBe(await (await root(request("/"))).text());
    expect((await empty(request("/docs"))).headers.get("set-cookie")).toBe(
      "__Host-spitzli-operator-session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mount boundary covers the shell, branded icons, nested panels and Scalar assets", async () => {
  const app = createOperator({ ...mounted, branding: {
    productName: "Example", favicon: "data:image/png;base64,iVBORw0KGgoAAAAB",
  } }, async () => Response.json({ items: [] }));
  const cookie = pair(sealCookie(config, "__Secure-spitzli-operator-session", { accessToken: "staff", csrf: "test" }, now() + 60, "/operator"));
  const get = (path: string) => app(request(path, cookie));
  const html = await (await app(request("/operator"))).text();
  expect(html).toContain('href="/operator/login"');
  expect(html).toContain('href="/operator/console.css"');
  const icon = html.match(/href="(\/operator\/account\/favicon-[a-f0-9]+\.png)"/)![1]!;
  for (const path of ["/", "/operator2/setup", "/login", "/api/auth/callback", "/setup", "/console.css",
    "/copy.js", "/docs/init.js", icon.slice("/operator".length)]) {
    expect((await get(path)).status).toBe(404);
  }
  expect((await get(icon)).headers.get("content-type")).toBe("image/png");
  expect((await get("/operator/console.css")).status).toBe(200);
  expect((await get("/operator/copy.js")).status).toBe(200);
  expect((await get("/operator/")).headers.get("location")).toBe("/operator/setup");
  expect((await app(request("/operator/docs"))).headers.get("location")).toBe("/operator/login?next=docs");
  const customers = await (await get("/operator/customers")).text();
  expect(customers).toContain('href="/operator/customers" aria-current="page"');
  expect(customers).toContain('action="/operator/customers"');
  expect(customers).toMatch(/src="\/operator\/copy\.js\?v=[a-f0-9]{16}"/);
  expect(customers).toContain("Hilfe zu „Einladungen“");
  expect(customers).toContain("Hilfe zu „E-Mail der Ansprechperson“");
  expectHelpLinks(customers, 6);
  const docs = await (await get("/operator/docs")).text();
  expect(docs).toContain('src="/operator/docs/scalar.js"');
  expect(docs).toContain('href="/operator/docs/openapi.json"');
  expect(docs).toContain(icon);
  expect(docs).toContain("/v1/operator/offerings");
  expect(docs).toContain("<details>");
  expect(await (await get("/operator/docs/init.js")).text()).toContain('url: "/operator/docs/openapi.json"');
  for (const page of [html, customers, docs, await (await get("/operator/missing")).text()]) {
    expect(page).not.toMatch(/(?:href|src|action)="\/(?!operator\/)/);
  }
});

test("staff OIDC, step-up, viewer navigation and logout use the mounted routes and scoped cookies", async () => {
  const ticket = "https://123.views.example.eu/.spitzli/redeem?ticket=" + "a".repeat(43);
  const callback = origin + "/operator/api/auth/callback";
  const idToken = "id." + "a".repeat(4000) + ".signature";
  const observed: { callback?: string | null; evidence?: string | null } = {};
  const app = createOperator(mounted, async (url, init) => {
    if (url === issuer + "/.well-known/openid-configuration") return Response.json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    });
    if (url === issuer + "/token") {
      observed.callback = (init?.body as URLSearchParams).get("redirect_uri");
      return Response.json({ access_token: "staff", token_type: "Bearer", expires_in: 3600, id_token: idToken });
    }
    if (url === config.coreOrigin + "/v1/operator/config") {
      return Response.json({ revision: 1, settings: {} }, { headers: { etag: '"1"' } });
    }
    if (url === config.coreOrigin + "/v1/operator/instances/123/viewer/ticket") {
      observed.evidence = new Headers(init?.headers).get("x-spitzli-step-up");
      return Response.json({ url: ticket });
    }
    return new Response(null, { status: 404 });
  });
  const start = await app(request("/operator/login?next=%2Finstances%2F123"));
  const authorize = new URL(start.headers.get("location")!);
  expect(authorize.origin).toBe(issuer);
  expect(authorize.searchParams.get("redirect_uri")).toBe(callback);
  const login = start.headers.get("set-cookie")!;
  expect(login).toStartWith("__Secure-spitzli-operator-login=");
  expect(login).toContain(attributes);
  const finish = await app(request("/operator/api/auth/callback?code=ok&state=" + authorize.searchParams.get("state"), pair(login)));
  expect(observed.callback).toBe(callback);
  expect(finish.headers.get("location")).toBe("/operator/instances/123");
  const cookies = finish.headers.getSetCookie();
  const names = ["login", "session", "step-up-0", "step-up-1"].map(name => "__Secure-spitzli-operator-" + name);
  expect(cookies.map(c => c.split("=")[0]).sort()).toEqual(names);
  for (const cookie of cookies) expect(cookie).toContain(attributes);
  expect(cookies).toContain(names[0] + "=" + attributes + "0");
  const all = cookies.map(pair).join("; ");
  const setup = await (await app(request("/operator/setup", all))).text();
  expect(setup).toContain('action="/operator/logout"');
  expect(setup).toContain('action="/operator/setup"');
  expect(setup).toMatch(/src="\/operator\/copy\.js\?v=[a-f0-9]{16}"/);
  expect(setup).toContain('href="/operator/console.css"');
  expect(setup).toContain("Hilfe zu „Konfigurationsrevision“");
  expect(setup).toContain("Hilfe zu „Gleichzeitige Aufträge“");
  expectHelpLinks(setup, 14);
  const csrf = setup.match(/name="csrf" value="([^"]+)"/)![1]!;
  const post = (path: string, cookie = all, from = origin) => app(new Request(origin + "/operator" + path, {
    method: "POST", headers: { origin: from, cookie }, body: new URLSearchParams({ csrf }),
  }));
  const viewer = "/instances/123/viewer/open";
  const missing = await post(viewer, pair(cookies.find(c => c.startsWith(names[1] + "="))!));
  expect(missing.status).toBe(403);
  expect(await missing.text()).toContain('href="/operator/login?next=%2Finstances%2F123"');
  expect((await post(viewer)).headers.get("location")).toBe(ticket);
  expect(observed.evidence).toBe(idToken);
  expect((await post("/logout", all, origin + "/operator")).status).toBe(403);
  const logout = await post("/logout");
  expect(logout.headers.get("location")).toBe("/operator/");
  expect(logout.headers.getSetCookie().sort()).toEqual(names.map(name => name + "=" + attributes + "0"));
});

test("neither panel accepts the other session, even renamed with a shared test key", async () => {
  const offline = async () => new Response(null, { status: 500 });
  const staff = createOperator(mounted, offline);
  const customer = createConsole({ ...config, accounts: { clientId: "accounts", scopes: "openid email" } }, offline);
  const session = { accessToken: "test", csrf: "test" };
  const consoleName = "__Host-spitzli-session", staffName = "__Secure-spitzli-operator-session";
  const accountName = "__Host-spitzli-account-session";
  const consoleCookie = pair(sealCookie(config, consoleName, session, now() + 60));
  const accountCookie = pair(sealCookie(config, accountName, session, now() + 60));
  const staffCookie = pair(sealCookie(config, staffName, session, now() + 60, "/operator"));
  for (const cookie of [consoleCookie, accountCookie, consoleCookie.replace(consoleName, staffName), accountCookie.replace(accountName, staffName)]) {
    expect((await staff(request("/operator/setup", cookie))).headers.get("location")).toBe("/operator/");
  }
  for (const cookie of [staffCookie, staffCookie.replace(staffName, consoleName)]) {
    expect((await customer(request("/projects/42/tools", cookie))).headers.get("location")).toBe("/login?next=%2Fprojects%2F42%2Ftools");
  }
  for (const cookie of [staffCookie, staffCookie.replace(staffName, accountName)]) {
    expect((await customer(request("/account", cookie))).headers.get("location")).toBe("/account/sign-in");
  }
  expect((await staff(request("/operator/", consoleCookie + "; " + staffCookie))).headers.get("location")).toBe("/operator/setup");
});

test("mounted identity fields explain known policies and escape provider labels", async () => {
  const revision = "a".repeat(64);
  const app = createOperator(mounted, async url => url.endsWith("/identity")
    ? Response.json({ instanceSettings: true, organizations: [], groups: [{ id: "login", title: "Anmeldung", variants: [] }] })
    : Response.json({
      revision, label: "Anmeldung", settings: {}, fields: [
        { key: "forceMfa", label: "MFA verlangen", kind: "boolean" },
        { key: "custom", label: "Eigene <Dauer>", kind: "duration" },
      ],
    }, { headers: { etag: `"${revision}"` } }));
  const cookie = pair(sealCookie(config, "__Secure-spitzli-operator-session", { accessToken: "staff", csrf: "test" }, now() + 60, "/operator"));
  const html = await (await app(request("/operator/identity", cookie))).text();
  expect(html).toContain('<form class="identity-settings" method="post"');
  expect(html).not.toContain('data-drawer=');
  expect(html).toContain('name="revision" value="'+revision+'"');
  expect(html).toContain('class="identity-save"');
  expectHelpLinks(html, 4);
  expect(html).toContain('action="/operator/identity?scope=instance&amp;group=login"');
  expect(html).toContain("weiteren Nachweis der Identität");
  expect(html).toContain("Hilfe zu „Eigene &lt;Dauer&gt;“");
  expect(html).toContain("3600s für eine Stunde");
});

test("revision drawers keep a native spec field and load one local editor at either mount", async () => {
  for (const basePath of ["", "/operator"]) {
    const app = createOperator({ ...config, basePath }, async () => Response.json({
      offerings: ["1", "2"].map(id => ({ id, slug: "demo", name: "Demo", visibility: "catalog", revisions: [] })),
    }));
    const name = basePath ? "__Secure-spitzli-operator-session" : "__Host-spitzli-operator-session";
    const cookie = pair(sealCookie(config, name, { accessToken: "staff", csrf: "test" }, now() + 60, basePath || "/"));
    const response = await app(request(basePath + "/offerings", cookie));
    const html = await response.text();
    expect(html).toContain('<textarea id="spec-1" name="spec"');
    expect(html).toContain('accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml"');
    expect(html.match(/editor\.js/g)).toHaveLength(1);
    expect(html).toContain(`src="${basePath}/editor.js"`);
    const nonce = html.match(/editor\.js" nonce="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    const policy = response.headers.get("content-security-policy");
    expect(policy).toContain(`style-src 'self' 'nonce-${nonce}'`);
    expect(policy).toContain("script-src 'self';");
    expect(policy).not.toContain("unsafe-");
    const asset = await app(request(basePath + "/editor.js"));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await asset.text()).toContain("cm-editor");
    if (basePath) expect((await app(request("/editor.js"))).status).toBe(404);
  }
});

test("offering drawer posts a versioned edit and reopens with Core conflicts under /operator", async () => {
  const item = { id: "123", slug: "portal", name: "Team & Co", version: 3, visibility: "catalog", saasMode: false, revisions: [] };
  let conflict = "";
  const app = createOperator(mounted, async (url, init) => {
    if (url === config.coreOrigin + "/v1/operator/offerings") return Response.json({ offerings: [item] });
    expect(url).toBe(config.coreOrigin + "/v1/operator/offerings/123");
    expect(init?.method).toBe("PATCH");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer staff");
    expect(JSON.parse(String(init?.body))).toEqual({ expectedVersion: 3, name: "Neu", visibility: "operator_invite", saasMode: true });
    return conflict ? Response.json({ code: conflict }, { status: 409 }) : Response.json({ id: item.id, version: 4 });
  });
  const cookie = pair(sealCookie(config, "__Secure-spitzli-operator-session", { accessToken: "staff", csrf: "test" }, now() + 60, "/operator"));
  const html = await (await app(request("/operator/offerings", cookie))).text();
  expect(html).toContain("<details><summary>Angebot bearbeiten</summary>");
  expect(html).toContain('action="/operator/offerings/123/edit"');
  expect(html).toContain('name="expectedVersion" value="3"');
  expect(html).toContain('value="Team &amp; Co"');
  expect(html).toContain('value="catalog" selected');
  const save = () => app(new Request(origin + "/operator/offerings/123/edit", {
    method: "POST", headers: { cookie, origin },
    body: new URLSearchParams({ csrf: "test", expectedVersion: "3", name: "Neu", visibility: "operator_invite", saasMode: "true" }),
  }));
  const saved = await save();
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe("/operator/offerings");
  for (const [code, reason] of Object.entries({
    saasPlanActive: "Deaktiviere zuerst den SaaS-Plan", saasPlan: "Aktiviere zuerst einen SaaS-Plan",
    saasPlanMismatch: "den aktiven SaaS-Plan", instanceSecrets: "Schlüsselbund", saasViewer: "Datenbank-Viewer",
    offeringVersion: "inzwischen geändert",
  })) {
    conflict = code;
    if (code === "offeringVersion") item.version++;
    const response = await save();
    expect(response.status).toBe(409);
    const body = await response.text();
    expect(body).toContain("<details open><summary>Angebot bearbeiten</summary>");
    expect(body).toContain('role="alert"');
    expect(body).toContain(reason);
    expect(body).toContain(`name="expectedVersion" value="${item.version}"`);
    expect(body).toContain(item.version === 3 ? 'value="Neu"' : 'value="Team &amp; Co"');
  }
});

test.each(["", "/operator"])("staff settings respect mount '%s', session, origin and CSRF", async basePath => {
  const app = createOperator({ ...config, basePath }, async () => Response.json({ email: "staff@example.eu" }));
  const name = basePath ? "__Secure-spitzli-operator-session" : "__Host-spitzli-operator-session";
  const cookie = pair(sealCookie(config, name, { accessToken: "staff", csrf: "test" }, now() + 60, basePath || "/"));
  const path = basePath + "/settings";
  expect((await app(request(path))).headers.get("location")).toBe(basePath + "/");
  const html = await (await app(request(path, cookie))).text();
  expect(html).toContain(`href="${path}" aria-current="page"`);
  expect(html).toContain(`action="${path}"`);
  expect(html).toContain(`action="${basePath}/logout"`);
  expect(html).not.toContain("/ui/console/");
  expect(html).toContain("staff@example.eu");
  expect(html.match(/name="csrf" value="test"/g)).toHaveLength(2);
  const post = (csrf: string, source = origin) => app(new Request(origin + path, {
    method: "POST", headers: { cookie, origin: source }, body: new URLSearchParams({ csrf, theme: "light", locale: "de" }),
  }));
  expect((await post("wrong")).status).toBe(403);
  expect((await post("test", issuer)).status).toBe(403);
  const saved = await post("test");
  expect(saved.status).toBe(303);
  expect(saved.headers.get("location")).toBe(path);
  expect(saved.headers.getSetCookie().map(pair)).toEqual(["spitzli-theme=light", "spitzli-locale=de"]);
  const preferences = saved.headers.getSetCookie().map(pair).join("; ");
  expect(await (await app(request(path, cookie + "; " + preferences))).text()).toContain('data-spitzli-theme="light"');
  expect(await (await app(request(basePath + "/", "spitzli-theme=dark"))).text()).toContain('data-spitzli-theme="dark"');
});

test("password rules are visible immediately and save inline at desktop and mobile widths", async () => {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  const revision = "f".repeat(64);
  const cookie = pair(sealCookie(config, "__Secure-spitzli-operator-session", { accessToken: "staff", csrf: "fixture" }, now()+120, "/operator"));
  const writes: unknown[] = [];
  const app = createOperator(mounted, (url, init) => {
    if (init?.method === "PUT") {
      writes.push([new Headers(init.headers).get("if-match"), JSON.parse(String(init.body))]);
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(url.endsWith("/identity")
      ? Response.json({instanceSettings:true, organizations:[], groups: Array.from({length:20},(_,i)=>({id:i?"group"+i:"password",title:i?"Sign-in and sessions":"Password rules",variants:[]}))})
      : Response.json({revision,label:"Password rules",settings:{minLength:10,hasUppercase:true},fields:[
        {key:"minLength",kind:"number",label:"Minimum length"},
        {key:"hasUppercase",kind:"boolean",label:"Require uppercase letters"},
      ]},{headers:{etag:'"'+revision+'"'}}));
  });
  try {
    const page = await browser.newPage({locale:"en", colorScheme:"dark"});
    await page.route("**/*",async route=>{
      const req=route.request();
      if(new URL(req.url()).origin!==origin)return route.abort();
      const response=await app(new Request(req.url(), {method:req.method(),headers:{...req.headers(),cookie},body:req.postData()}));
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    for(const width of [1280,390]) {
      await page.setViewportSize({width,height:900});
      await page.goto(origin+"/operator/identity?scope=instance&group=password");
      const form=page.locator(".identity-panel > form.identity-settings");
      const field=form.locator('input[type="number"]');
      expect(await field.isVisible()).toBeTrue();
      expect(await form.locator('input[type="checkbox"]').isChecked()).toBeTrue();
      expect(await page.locator(".identity-panel dialog,.identity-panel .sz-dialog-trigger").count()).toBe(0);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      await field.fill("12");
      await Promise.all([page.waitForResponse(r=>r.request().method()==="POST"),form.locator('button[type="submit"]').click()]);
    }
    expect(writes).toEqual(Array(2).fill(['"'+revision+'"',{minLength:12}]));
  } finally {await browser.close()}
},20000);
