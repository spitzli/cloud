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
      ] }));
    }
    return Promise.resolve(Response.json({}, { status: url.endsWith("/40") ? 409 : 200 }));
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
  expect(listed).toContain('href="/customers?before=40"');
  expect((await post("/customers/41/retry")).headers.get("location")).toBe("/customers");
  expect((await post("/customers/41/revoke")).status).toBe(303);
  expect((await post("/customers/40/revoke")).status).toBe(409);
  expect((await post("/customers/x/revoke")).status).toBe(404);
  expect((await customersPanel(config, fetcher, new Request(`${config.origin}/customers?before=x`), session, same)).status).toBe(400);
  expect(calls).toEqual([
    `GET ${config.coreOrigin}/v1/operator/customer-invitations?before=99`,
    `POST ${config.coreOrigin}/v1/operator/customer-invitations/41/retry`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/41`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/40`,
  ]);
});
