import { expect, test } from "bun:test";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { customersPanel } from "./customers.js";

const config = { origin: "https://operator.example", coreOrigin: "https://core.example" } as ConsoleConfig;
const session = { accessToken: "staff", csrf: "c".repeat(43) };
const same = (given: string, expected: string) => given === expected;

test("Customer invitations page, retry with the stored key and revoke", async () => {
  const calls: string[] = [];
  const fetcher: Fetch = (url, init) => {
    calls.push(`${init?.method} ${url}`);
    if (init?.method === "GET") {
      return Promise.resolve(Response.json({ next: "40", items: [
        { id: "41", name: "Kappa GmbH", slug: "kappa", email: "k@kappa.example", state: "pending", createdAt: 1, expiresAt: 2 },
        { id: "40", name: "Lambda AG", slug: "lambda", email: null, state: "revoked", createdAt: 1, expiresAt: 2 },
        { id: "39", name: "My AG", slug: "my", email: null, state: "revoked", providerCleanup: true, createdAt: 1, expiresAt: 2 },
        { id: "38", name: "Nu AG", slug: "nu", email: null, state: "expired", providerCleanup: true, cleanupHold: true, createdAt: 1, expiresAt: 2 },
        { id: "37", name: "Xi AG", slug: "xi", email: null, state: "started", organization: "9", organizationArchived: true, createdAt: 1, expiresAt: 2 },
      ] }));
    }
    if (url.endsWith("/36")) return Promise.resolve(Response.json({ error: "verified", code: "accountVerified" }, { status: 409 }));
    return Promise.resolve(Response.json({}, { status: url.endsWith("/40") ? 409 : url.endsWith("/39") ? 202 : 200 }));
  };
  const post = (path: string) => customersPanel(config, fetcher, new Request(config.origin + path, {
    method: "POST", headers: { origin: config.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: session.csrf }),
  }), session, same);

  const listed = await (await customersPanel(config, fetcher, new Request(`${config.origin}/customers?before=99`), session, same)).text();
  expect(listed).toContain('action="/customers/41/retry"');
  expect(listed).toContain('action="/customers/41/revoke"');
  expect(listed).not.toContain("/customers/40/");
  // A revoked row whose provider organization is not confirmed removed offers the repeat.
  expect(listed).toContain('action="/customers/39/revoke"');
  expect(listed).toContain("Bereinigung wiederholen");
  expect(listed).toContain("noch nicht entfernt");
  // A verified account is only removed deliberately; an archived organization's provider side on request.
  expect(listed).toContain('action="/customers/38/remove"');
  expect(listed).not.toContain('action="/customers/38/revoke"');
  expect(listed).toContain("Konto bestätigt");
  expect(listed).toContain('action="/customers/37/revoke"');
  expect(listed).toContain('maxlength="200"');
  expect((await post("/customers/39/revoke")).status).toBe(303);
  const verified = await post("/customers/36/revoke");
  expect(verified.status).toBe(409);
  expect(await verified.text()).toContain('action="/customers/36/remove"');
  expect((await post("/customers/38/remove")).status).toBe(303);
  expect((await customersPanel(config, fetcher, new Request(`${config.origin}/customers/41`, { method: "PUT" }), session, same)).status).toBe(405);
  expect(listed).toContain('href="/customers?before=40"');
  expect((await post("/customers/41/retry")).headers.get("location")).toBe("/customers");
  expect((await post("/customers/41/revoke")).status).toBe(303);
  expect((await post("/customers/40/revoke")).status).toBe(409);
  expect((await post("/customers/x/revoke")).status).toBe(404);
  expect((await customersPanel(config, fetcher, new Request(`${config.origin}/customers?before=x`), session, same)).status).toBe(400);
  expect(calls).toEqual([
    `GET ${config.coreOrigin}/v1/operator/customer-invitations?before=99`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/39`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/36`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/38?confirm=verified-account`,
    `POST ${config.coreOrigin}/v1/operator/customer-invitations/41/retry`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/41`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/40`,
  ]);
});
