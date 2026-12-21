import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperator, stepUpCookies } from "./server.js";
import { createConsole } from "../console/server.js";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { type Installation, operatorClient, installation, operationId, PluginError } from "./plugin-client.js";
import { controls, parseFields, results } from "./plugin-fields.js";

const origin = "https://operator.example",
  coreOrigin = "http://127.0.0.1:8090";
const id = "9007199254740993";
const route = "/plugins/control/" + id;
const endpoint = coreOrigin + "/v1/operator/plugin-control";
function sample(): Installation {
  const settingsSchema = {
    type: "object",
    additionalProperties: false,
    required: ["name", "days"],
    properties: {
      name: { type: "string", title: "Display name", minLength: 1 },
      days: { type: "integer", title: "Retention", minimum: 1, maximum: 30, default: 7 },
      enabled: { type: "boolean", title: "Enabled" },
      region: { type: "string", enum: ["de", "fi"] },
      labels: { type: "array", items: { type: "string" } },
    },
  };
  return {
    id,
    plugin: "example.backup",
    title: "Backups",
    scope: { kind: "project", id: "9007199254740994" },
    state: "disabled",
    version: "1.0.0",
    revision: 4,
    digest: "a".repeat(64),
    settingsSchema,
    settings: { name: "User <name>", enabled: false, labels: ["A&B"] },
    secretSlots: ["storage"],
    secretAliases: ["archive-eu"],
    secrets: { storage: "archive-eu" },
    requirements: [{ name: "bucket", kind: "bucket", optional: false, multiple: true, choices: ["10", "11"] }],
    dependencies: { bucket: ["10"] },
    actions: [
      {
        name: "status",
        title: "Check backup",
        write: false,
        permission: "backup.read",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: { label: { type: "string", title: "Result name" } } },
      },
      {
        name: "create",
        title: "Start backup",
        write: true,
        permission: "backup.write",
        inputSchema: { type: "object", properties: { name: { type: "string" } } },
        outputSchema: { type: "object", properties: { count: { type: "integer" } } },
      },
    ],
    permissions: ["backup.read", "backup.write"],
    grants: ["backup.read"],
    releases: [
      {
        digest: "b".repeat(64),
        version: "1.1.0",
        settingsSchema,
        secretAliases: ["archive-eu"],
        secretSlots: ["storage"],
      },
    ],
    ui: {
      domain: "example.backup",
      translations: {
        de: {
          "Display name": "Anzeigename",
          Backups: "Sicherungen",
          Retention: "Aufbewahrung",
          "User <name>": "never translate user data",
          "Check backup": "Sicherung prüfen",
        },
      },
    },
  };
}
function fixture(basePath = "") {
  const config: ConsoleConfig = {
    origin,
    basePath,
    coreOrigin,
    issuer: origin,
    clientId: "staff",
    scopes: "openid",
    key: randomBytes(32),
    bind: "127.0.0.1",
    port: 8090,
  };
  const item = sample();
  const session = sealCookie(
    config,
    (basePath ? "__Secure-" : "__Host-") + "spitzli-operator-session",
    { csrf: "guard", accessToken: "staff-fixture" },
    now() + 60,
    basePath || "/",
  ).split(";")[0]!;
  const elevated =
    session +
    "; " +
    stepUpCookies(config, "step-up")
      .map((s) => s.split(";")[0])
      .join("; ");
  const writes: Request[] = [];
  const state = { status: 200, allow: true };
  const fixtureReply = (url:string, init?:RequestInit) => {
    const req = new Request(url, init);
    expect(req.headers.get("authorization")).toBe("Bearer staff-fixture");
    expect(req.headers.has("cookie")).toBeFalse();
    expect(req.redirect).toBe("error");
    if (url === coreOrigin + "/v1/operator/plugins") return Response.json({ items: [], controlPlane: true });
    if (url === endpoint + "/catalog") {
      expect(req.headers.has("x-spitzli-step-up")).toBeFalse();
      return state.allow ? Response.json({ items: [item] }) : new Response("hidden", { status: 403 });
    }
    expect(url.startsWith(endpoint + "/" + id + "/")).toBeTrue();
    writes.push(req);
    if (state.status !== 200) return new Response("do-not-reflect", { status: state.status });
    return Response.json({
      revision: 5,
      result: url.endsWith("diagnostics")
        ? { healthy: true, dependenciesReady: false, latencyMs: 32, version: "1.0.0" }
        : { label: "<script>alert(1)</script>", secret: "forbidden", other: "undeclared" },
    });
  };
  const fetcher: Fetch = (url,init) => Promise.resolve(fixtureReply(url,init));
  const app = createOperator(config, fetcher);
  const get = (path: string, language = "", cookie = session) =>
    app(new Request(origin + basePath + path, { headers: { cookie, "accept-language": language } }));
  const send = (form: Record<string, string>, cookie = elevated, from = origin, more = "") => {
    const body = new URLSearchParams({
      csrf: "guard",
      operationId: "f".repeat(32),
      source: item.digest,
      revision: "4",
      ...form,
    });
    return app(
      new Request(origin + basePath + route, {
        method: "POST",
        headers: { cookie, origin: from },
        body: new URLSearchParams(body.toString() + more),
      }),
    );
  };
  return { item, app, session, elevated, send, get, writes, state, config, fetcher };
}
const fields = {
  field_0: "Alice & Bob",
  field_1: "4",
  field_2: "1",
  field_3: "0",
  field_4: '["hello"]',
  slot_0: "archive-eu",
};
for (const mount of ["", "/operator"]) {
  test("Operator installation discovery, bound lifecycle and private results at " + (mount || "/"), async () => {
    const f = fixture(mount);
    expect((await f.get(route, "", "")).status).toBe(303);
    expect((await f.get("/plugins")).status).toBe(200);
    expect(await (await f.get("/plugins", "de")).text()).toContain(`href="${mount + route}"`);
    const settings = await (await f.get(route + "?tab=configuration", "de")).text();
    expect(settings).toContain('lang="de"');
    expect(settings).toContain("Anzeigename");
    expect(settings).toContain("User &lt;name&gt;");
    expect(settings).not.toContain("never translate user data");
    expect(settings).toContain('value="archive-eu" selected');
    expect(settings).toContain('value="7"');
    expect(await (await f.get(route)).text()).toContain('lang="en"');
    const configure = { method: "configure", confirm: "configure", target: f.item.digest, ...fields };
    expect((await f.send(configure, f.session)).status).toBe(403);
    expect((await f.send(configure, f.elevated, "https://other.invalid")).status).toBe(403);
    expect((await f.send({ ...configure, csrf: "invalid" })).status).toBe(403);
    expect((await f.send({ ...configure, revision: "3" })).status).toBe(409);
    expect((await f.send({ ...configure, field_1: "0" })).status).toBe(422);
    expect((await f.send({ ...configure, slot_0: "other" })).status).toBe(400);
    expect((await f.send(configure, f.elevated, origin, "&field_0=duplicate")).status).toBe(400);
    expect((await f.send({ ...configure, source: "c".repeat(64) })).status).toBe(409);
    expect((await f.send({ ...configure, field_4: "[9007199254740993]" })).status).toBe(422);
    expect((await f.send({ ...configure, operationId: "one" })).status).toBe(400);
    expect(f.writes).toHaveLength(0);
    expect((await f.send(configure)).headers.get("location")).toBe(mount + route);
    expect(f.writes[0]!.headers.get("x-spitzli-step-up")).toBe("step-up");
    expect(await f.writes[0]!.json()).toEqual({
      revision: 4,
      operationId: "f".repeat(32),
      settings: { name: "Alice & Bob", days: 4, enabled: false, region: "de", labels: ["hello"] },
      secrets: { storage: "archive-eu" },
    });
    expect(
      (await f.send({ method: "bind", confirm: "bind", dep_0: "10" }, f.elevated, origin, "&dep_0=11")).status,
    ).toBe(303);
    expect(((await f.writes.at(-1)!.json()) as { dependencies: unknown }).dependencies).toEqual({
      bucket: ["10", "11"],
    });
    expect((await f.send({ method: "bind", confirm: "bind", dep_0: "12" })).status).toBe(400);
    expect(
      (await f.send({ ...configure, method: "upgrade", confirm: "upgrade", target: "b".repeat(64) })).status,
    ).toBe(303);
    expect((await f.send({ method: "activate", confirm: "activate", grant: "other" })).status).toBe(400);
    expect((await f.send({ method: "activate", confirm: "activate", grant: "backup.read" })).status).toBe(303);
    f.item.state = "active";
    expect((await f.send(configure)).status).toBe(409);
    expect((await f.send({ method: "invoke", action: "create", confirm: "invoke" })).status).toBe(403);
    const html = await (await f.send({ method: "invoke", action: "status" })).text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("forbidden");
    expect(html).not.toContain("undeclared");
    expect(html).not.toContain("Start backup");
    expect(f.writes.at(-1)!.headers.has("x-spitzli-step-up")).toBeFalse();
    expect(await (await f.send({ method: "diagnostics" })).text()).toContain("32 ms");
    f.item.grants.push("backup.write");
    expect((await f.send({ method: "invoke", action: "create", field_0: "backup" })).status).toBe(400);
    expect(
      (await f.send({ method: "invoke", action: "create", field_0: "backup", confirm: "invoke" })).status,
    ).toBe(200);
    f.state.status = 503;
    const uncertain = await f.send({ method: "disable", confirm: "disable" });
    expect(uncertain.status).toBe(503);
    expect(await uncertain.text()).not.toContain("do-not-reflect");
    f.state.status = 200;
    expect((await f.send({ method: "disable", confirm: "disable" })).status).toBe(303);
    f.item.state = "disabled";
    expect((await f.send({ method: "uninstall" })).status).toBe(400);
    expect((await f.send({ method: "uninstall", confirm: "uninstall" })).status).toBe(303);
    f.item.state = "available";
    expect((await f.send({ method: "install", confirm: "install" })).status).toBe(303);
    f.state.allow = false;
    expect((await f.get(route)).status).toBe(403);
    expect((await f.send({ method: "install", confirm: "install" })).status).toBe(403);
  });
}
test("No installation route or catalog request on the customer Console", async () => {
  const f = fixture();
  let calls = 0;
  const app = createConsole(f.config, () => {
    calls++;
    return Promise.resolve(new Response(null, { status: 401 }));
  });
  const reply = await app(new Request(origin + route, { headers: { cookie: f.elevated } }));
  expect([303, 404]).toContain(reply.status);
  expect(calls).toBe(0);
});
test("Invalid release metadata, unsafe credentials and untranslated dynamic values", () => {
  const p = sample();
  expect(installation(p)).toBeTrue();
  expect(installation({ ...p, ui: { domain: "other", translations: {} } })).toBeFalse();
  expect(installation({ ...p, id: 42 })).toBeFalse();
  expect(installation({ ...p, digest: "not-pinned" })).toBeFalse();
  expect(() => controls(p, { properties: { password: { type: "string" } } }, {})).toThrow(PluginError);
  expect(() =>
    parseFields(
      { type: "object", properties: { value: { type: "string" } } },
      new URLSearchParams("field_0=sk_test_forbidden") as unknown as FormData,
    ),
  ).toThrow(PluginError);
  expect(results(p, { properties: { value: {} } }, { value: "sk_test_forbidden" })).not.toContain("forbidden");
});
test("Actual Chromium navigation and typed settings with mount and German catalog", async () => {
  const f = fixture("/operator");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "de", viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(4000);
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (new URL(req.url()).origin !== origin) return route.abort();
      const res = await f.app(
        new Request(req.url(), {
          method: req.method(),
          headers: { ...req.headers(), cookie: f.elevated, "accept-language": "de" },
          body: req.postData(),
        }),
      );
      if (res.status === 303) return route.fulfill({ status: 204 });
      return route.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: Buffer.from(await res.arrayBuffer()),
      });
    });
    await page.goto(origin + "/operator/plugins");
    await page.getByRole("link", { name: /Sicherungen/ }).click();
    await page.getByRole("link", { name: "Einstellungen", exact: true }).click();
    await page.getByLabel("Anzeigename").fill("Neuer Name");
    await page.getByLabel("Aufbewahrung").fill("12");
    await page.getByLabel("Änderung bestätigen").check();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
    const response = page.waitForResponse((r) => r.request().method() === "POST");
    await page.getByRole("button", { name: "Einstellungen speichern" }).click();
    expect((await response).status()).toBe(204);
    expect(f.writes).toHaveLength(1);
    const body = (await f.writes[0]!.json()) as { settings: { name: string; days: number } };
    expect(body.settings.name).toBe("Neuer Name");
    expect(body.settings.days).toBe(12);
  } finally {
    await browser.close();
  }
});
test("Node 24 and Bun SDK/CLI use the private catalog and never send a step-up on reads", async () => {
  const f = fixture();
  const tokenDir = mkdtempSync(join(tmpdir(), "plugin-cli-"));
  for (const [name, value] of [
    ["staff", "staff-fixture"],
    ["step", "step-up"],
  ] as const)
    writeFileSync(join(tokenDir, name), value, { mode: 0o600 });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      expect(req.headers.get("authorization")).toBe("Bearer staff-fixture");
      if (req.method === "GET") return Response.json({ items: [f.item] });
      expect(req.headers.get("x-spitzli-step-up")).toBe("step-up");
      return Response.json({ revision: 5, result: {} });
    },
  });
  try {
    const client = operatorClient({ origin: server.url.origin, accessToken: "staff-fixture" });
    expect((await client.catalog())[0]?.id).toBe(id);
    expect(operationId()).toMatch(/^[a-f0-9]{32}$/);
    for (const exe of [process.execPath, "node"]) {
      async function run(args: string[]) {
        const child = Bun.spawn([exe, join(import.meta.dir, "plugin-cli.ts"), ...args], {
          env: {
            ...process.env,
            SPITZLI_OPERATOR_ORIGIN: server.url.origin,
            SPITZLI_OPERATOR_TOKEN_FILE: join(tokenDir, "staff"),
            SPITZLI_OPERATOR_STEP_UP_FILE: join(tokenDir, "step"),
          },
          stdin: new Blob([JSON.stringify({ revision: 4, operationId: "a".repeat(32), grants: ["backup.read"] })]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const code = await child.exited;
        return { code, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() };
      }
      const detail = await run(["describe", id]);
      expect(detail.code).toBe(0);
      expect((JSON.parse(detail.out) as Installation).id).toBe(id);
      expect((await run(["activate", id])).code).toBe(1);
      const write = await run(["activate", id, "--confirm"]);
      expect(write.code).toBe(0);
      expect((JSON.parse(write.out) as {revision:number}).revision).toBe(5);
      expect(write.out + write.err).not.toContain("step-up");
    }
  } finally {
    await server.stop(true);
    rmSync(tokenDir, { recursive: true, force: true });
  }
});
