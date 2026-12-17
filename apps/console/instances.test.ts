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
  const offering = { slug: "crm", name: "CRM", revision: 2, spec: { fields: [] } };
  const route = (path: string, method?: string, data?: object) => {
    calls.push({ path, method, data });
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
