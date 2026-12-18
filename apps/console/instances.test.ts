import { expect, test } from "bun:test";
import { instancesPage, submittedValues } from "./instances.js";
import { parseSpec } from "../operator/offerings.js";

test("Instance forms map controls to typed values and keep secrets write-only", () => {
  const fields = [
    { id: "tenant", type: "uuid", edit: ["org_admin"] },
    { id: "seats", type: "int", edit: ["org_admin"] },
    { id: "beta", type: "bool", edit: ["org_admin"] },
    { id: "token", type: "text", secret: true, edit: ["org_admin"] },
  ] as const;
  const form = (entries: Record<string, string>) => new URLSearchParams(entries) as unknown as FormData;
  const typed = fields.map(field => ({ ...field, edit: [...field.edit] }));
  expect(submittedValues(typed, form({ "value.tenant": " a ", "value.seats": "7", "value.beta": "true", "value.token": " s " })))
    .toEqual({ tenant: "a", seats: 7, beta: true, token: " s " });
  // Unchanged values and an empty secret are left out, so an edit only sends what changed.
  expect(submittedValues(typed, form({ "value.tenant": "a", "value.seats": "8", "value.beta": "true", "value.token": "" }),
    { tenant: "a", seats: 7, beta: true })).toEqual({ seats: 8 });
  expect(submittedValues(typed, form({}), { beta: true })).toEqual({ beta: false });
  expect(submittedValues(typed, form({ "value.seats": "1.5" }))).toBeUndefined();
  expect(submittedValues(typed, form({ "value.beta": "yes" }))).toBeUndefined();
});

test("Offering specifications are accepted as JSON or YAML", () => {
  expect(parseSpec('{"schema":1}')).toEqual({ schema: 1 });
  expect(parseSpec("schema: 1\nfields: []\n")).toEqual({ schema: 1, fields: [] });
});

test("Instance creation sends the revision the form was built from and cancel-delete posts to Core", async () => {
  const org = "1000000000000000001";
  const calls: { path: string; method?: string; data?: object }[] = [];
  const offering = { slug: "crm", name: "CRM", revision: 2, deleteGraceSeconds: 604800, spec: { fields: [] } };
  const route = (path: string, method?: string, data?: object) => {
    calls.push({ path, method, data });
    if (path.endsWith("/workspaces")) return Response.json({ items: [] });
    if (path.endsWith("/offerings")) return Response.json({ offerings: [offering] });
    if (method === "POST" && path.endsWith("/instances")) {
      return (data as { revision: number }).revision === 2
        ? Response.json({ id: "1000000000000000009", state: "provisioning", desiredGeneration: 1 }, { status: 201 })
        : new Response(null, { status: 412 });
    }
    if (path.endsWith("/cancel-delete")) return Response.json({ id: "1000000000000000009", state: "reconciling", desiredGeneration: 3 });
    return Response.json({ id: org, name: "Org", role: "owner" });
  };
  const core = (path: string, method?: string, data?: object) => Promise.resolve(route(path, method, data));
  const expired = () => new Response(null, { status: 401 });
  const form = (entries: Record<string, string>) => new URLSearchParams(entries) as unknown as FormData;
  const url = new URL("https://console.example/");
  const createView = await instancesPage(core, expired, org, ["new"], new URL("?offering=crm", url));
  expect(await createView.text()).toContain("Löschfrist: 7 Tage");
  const created = await instancesPage(core, expired, org, ["new"], url,
    form({ offering: "crm", revision: "2", project: "1000000000000000002", slug: "acme" }));
  expect(created.status).toBe(303);
  expect(calls.find(call => call.method === "POST")?.data).toMatchObject({ revision: 2, slug: "acme" });
  const stale = await instancesPage(core, expired, org, ["new"], url,
    form({ offering: "crm", revision: "1", project: "1000000000000000002", slug: "acme" }));
  expect(stale.status).toBe(412);
  const missing = await instancesPage(core, expired, org, ["new"], url,
    form({ offering: "crm", project: "1000000000000000002", slug: "acme" }));
  expect(missing.status).toBe(400);
  const cancelled = await instancesPage(core, expired, org, ["1000000000000000009", "cancel-delete"], url, form({}));
  expect(cancelled.status).toBe(303);
  expect(calls.at(-1)).toMatchObject({ path: `/v1/account/organizations/${org}/instances/1000000000000000009/cancel-delete`, method: "POST" });
});

test("The database viewer opens by top-level navigation to the ticket URL and operator access is the owner's toggle", async () => {
  const org = "1000000000000000001", instance = "1000000000000000009";
  const calls: { path: string; method?: string; data?: object }[] = [];
  const ticket = `https://${instance}.views.example.eu/.spitzli/redeem?ticket=${"a".repeat(43)}`;
  const core = (path: string, method?: string, data?: object) => {
    calls.push({ path, method, data });
    if (path.endsWith("/viewer/ticket")) return Promise.resolve(Response.json({ url: ticket, expiresIn: 60 }));
    if (path.endsWith("/viewer/operator-access")) return Promise.resolve(Response.json({ operatorAccess: true }));
    return Promise.resolve(Response.json({ id: org, name: "Org", role: "owner" }));
  };
  const form = (entries: Record<string, string>) => new URLSearchParams(entries) as unknown as FormData;
  const url = new URL("https://console.example/");
  const opened = await instancesPage(core, () => new Response(null, { status: 401 }), org, [instance, "viewer", "open"], url, form({}));
  expect(opened.status).toBe(303);
  expect(opened.headers.get("location")).toBe(ticket);
  expect(opened.headers.get("referrer-policy")).toBe("no-referrer");
  const allowed = await instancesPage(core, () => new Response(null, { status: 401 }), org, [instance, "viewer", "operator-access"], url,
    form({ allowed: "true" }));
  expect(allowed.status).toBe(303);
  expect(calls.at(-1)).toMatchObject({ method: "PUT", data: { allowed: true } });
  const invalid = await instancesPage(core, () => new Response(null, { status: 401 }), org, [instance, "viewer", "operator-access"], url,
    form({ allowed: "maybe" }));
  expect(invalid.status).toBe(400);
  const lifted = await instancesPage(core, () => new Response(null, { status: 401 }), org, [instance, "viewer", "blocks", "1000000000000000007", "lift"], url,
    form({}));
  expect(lifted.status).toBe(303);
  expect(calls.at(-1)).toMatchObject({ method: "DELETE" });
  expect(calls.at(-1)?.path).toEndWith(`/instances/${instance}/viewer/blocks/1000000000000000007`);
});

test("Deletion warnings use known durations and cancellation follows the deadline", async () => {
  const org = "1000000000000000001", id = "1000000000000000009";
  const detail = {
    id, slug: "acme", state: "ready", deleteGraceSeconds: 0, address: "acme.example.invalid",
    spec: { fields: [] }, values: {}, secrets: [], createdAt: 1,
  };
  const core = (path: string) => Promise.resolve(Response.json(
    path.endsWith("/secret-events") ? { items: [] } : path.endsWith(id) ? detail : { id: org, name: "Org", role: "owner" },
  ));
  const view = async () => (await instancesPage(core, () => new Response(null, { status: 401 }),
    org, [id], new URL("https://console.example/"))).text();
  expect(await view()).toContain("Die Löschung beginnt sofort und kann nicht abgebrochen werden.");
  Object.assign(detail, { deleteGraceSeconds: undefined });
  expect(await view()).not.toContain("Die Löschfrist beträgt");
  Object.assign(detail, { state: "deleting", deleteAfter: Math.floor(Date.now() / 1000) + 60 });
  expect(await view()).toContain("Löschung ab");
  expect(await view()).toContain("Löschung abbrechen");
  Object.assign(detail, { deleteGraceSeconds: 0 });
  expect(await view()).toContain("Löschung abbrechen");
  Object.assign(detail, { deleteAfter: Math.floor(Date.now() / 1000) });
  expect(await view()).not.toContain("Löschung abbrechen");
});

test("offering labels are escaped while control names and unlabeled fallbacks keep the ID", async () => {
  const org = "15";
  const offering = { name: "Portal", slug: "portal", revision: 1, spec: {
    fields: [
      { id: "region", label: "Region <EU>", type: "text", edit: ["org_admin"] },
      { id: "sync", label: "Synchronisieren", type: "bool", edit: ["org_admin"] },
      { id: "legacy", type: "text", edit: ["org_admin"] },
    ],
    generated: [{ id: "pass", label: "Startpasswort" }],
  } };
  const core = (path: string) => Promise.resolve(Response.json(
    path.endsWith("/offerings") ? { offerings: [offering] } : path.endsWith("/workspaces")
      ? { items: [] } : { id: org, name: "Team", role: "owner" },
  ));
  const page = await instancesPage(core, () => new Response(null, { status: 401 }), org, ["new"],
    new URL("https://console.example/new?offering=portal"));
  const html = await page.text();
  expect(html).toContain("Region &lt;EU&gt;");
  expect(html).toContain('name="value.region"');
  expect(html).toContain("Synchronisieren");
  expect(html).toContain('name="value.sync"');
  expect(html).toContain("<code>legacy</code>");
  expect(html).toContain("<li>Startpasswort</li>");
});

test("allowing operator access is a short confirmation and keeps the original form", async () => {
  const route = (path: string) => {
    if (path.endsWith("/viewer")) return Response.json({ enabled: true, operatorAccess: false, grants: [], blocks: [] });
    if (path.endsWith("/44")) return Response.json({
      id: "44", slug: "demo", state: "ready", spec: { fields: [], tools: [{ id: "database-viewer" }] },
      secrets: [], values: {}, address: "demo.example", createdAt: 1,
    });
    if (path.endsWith("/15")) return Response.json({ id: "15", name: "Team", role: "owner" });
    return Response.json({ items: [] });
  };
  const page = await instancesPage(path => Promise.resolve(route(path)), () => new Response(null, { status: 401 }), "15", ["44"], new URL("https://console.example/"));
  const html = await page.text();
  expect(html).toContain("<details data-confirm><summary>Betreiberzugriff erlauben</summary>");
  expect(html).toContain('action="/account/organizations/15/instances/44/viewer/operator-access"');
  expect(html).toContain('name="allowed" value="true"');
});
