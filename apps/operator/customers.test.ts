import { expect, test } from "bun:test";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import limits from "../../tests/customer-invitation-limits.json";
import { customersPanel, validInvitationInput } from "./customers.js";

const config = { origin: "https://operator.example", coreOrigin: "https://core.example" } as ConsoleConfig;
const session = { accessToken: "staff", csrf: "c".repeat(43) };
const same = (given: string, expected: string) => given === expected;

test("Customer invitations page, retry with the stored key and revoke", async () => {
  const calls: string[] = [];
  let submitted: unknown;
  const fetcher: Fetch = (url, init) => {
    if (typeof init?.body === "string") submitted = JSON.parse(init.body);
    calls.push(`${init?.method} ${url}`);
    if (init?.method === "GET") {
      return Promise.resolve(Response.json({ next: "40", items: [
        { id: "42", name: "Unbekannt", slug: "unknown", state: "expired", providerCleanup: true, cleanupHold: true, holdReason: "provider_id_unknown", createdAt: 1, expiresAt: 2 },
        { id: "41", name: "Kappa GmbH", slug: "kappa", email: "k@kappa.example", state: "pending", createdAt: 1, expiresAt: 2 },
        { id: "40", name: "Lambda AG", slug: "lambda", email: null, state: "revoked", createdAt: 1, expiresAt: 2 },
        { id: "39", name: "My AG", slug: "my", email: null, state: "revoked", providerCleanup: true, createdAt: 1, expiresAt: 2 },
        { id: "38", name: "Nu AG", slug: "nu", email: null, state: "expired", providerCleanup: true, cleanupHold: true, holdReason: "verified_account", createdAt: 1, expiresAt: 2 },
        { id: "37", name: "Xi AG", slug: "xi", email: null, state: "started", organization: "9", organizationArchived: true, createdAt: 1, expiresAt: 2 },
        { id: "34", name: "Pi AG", slug: "pi", email: null, state: "revoked", providerCleanup: true, cleanupHold: true, holdReason: "foreign_account", createdAt: 1, expiresAt: 2 },
        { id: "33", name: "Rho AG", slug: "rho", email: null, state: "revoked", providerCleanup: true, cleanupHold: true, holdReason: "removal_unguarded", createdAt: 1, expiresAt: 2 },
        { id: "30", name: "Tau AG", slug: "tau", state: "revoked", providerCleanup: true, cleanupHold: true, holdReason: "linked_elsewhere", createdAt: 1, expiresAt: 2 },
        { id: "35", name: "Omi AG", slug: "omi", email: null, state: "joined", organization: "8", organizationArchived: true, providerRemoved: true, createdAt: 1, expiresAt: 2 },
      ] }));
    }
    if (url.endsWith("/42")) return Promise.resolve(Response.json({ failure: "provider_id_unknown" }, { status: 202 }));
    if (url.includes("/32?")) return Promise.resolve(Response.json({ state: "revoked", cleanupPending: true, failure: "foreign_account", code: "foreignAccount" }, { status: 202 }));
    if (url.endsWith("/31")) return Promise.resolve(Response.json({ error: "unguarded", code: "removalUnguarded" }, { status: 409 }));
    if (url.endsWith("/36")) return Promise.resolve(Response.json({ state: "revoked", cleanupPending: true, failure: "verified_account", code: "accountVerified" }, { status: 202 }));
    return Promise.resolve(Response.json({}, { status: url.endsWith("/40") ? 409 : url.endsWith("/39") ? 202 : 200 }));
  };
  const post = (path: string) => customersPanel(config, fetcher, new Request(config.origin + path, {
    method: "POST", headers: { origin: config.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: session.csrf }),
  }), session, same);

  const listed = await (await customersPanel(config, fetcher, new Request(`${config.origin}/customers?before=99`), session, same)).text();
  expect(listed).toContain("manueller Abgleich");
  expect(listed).toContain("<details data-confirm><summary>Manuellen Abgleich bestätigen</summary>");
  expect(listed).toContain('action="/customers/42/reconcile"');
  expect(listed).not.toContain("/customers/42/revoke");
  expect(listed).not.toContain("/customers/42/retry");
  const unknown = await post("/customers/42/revoke");
  expect(unknown.status).toBe(409);
  const unknownText = await unknown.text();
  expect(unknownText).toContain("provider_id_unknown");
  expect(unknownText).toContain("Prüfe das eingeladene Konto in ZITADEL");
  expect((await post("/customers/42/reconcile")).status).toBe(303);
  expect(listed).toContain('action="/customers/41/retry"');
  expect(listed).toContain('action="/customers/41/revoke"');
  expect(listed).not.toContain("/customers/40/");
  // A revoked row whose invitee is not confirmed removed offers the repeat.
  expect(listed).toContain('action="/customers/39/revoke"');
  expect(listed).toContain("Bereinigung wiederholen");
  expect(listed).toContain("noch nicht entfernt");
  // A verified account is only removed deliberately; an archived organization's invitee on request.
  expect(listed).toContain('action="/customers/38/remove"');
  expect(listed).not.toContain('action="/customers/38/revoke"');
  expect(listed).toContain("Verifizierung oder Anmeldeeinrichtung erkannt");
  expect(listed).toContain('action="/customers/37/revoke"');
  // A foreign account is never removed deliberately; it and a plugin without the removal guard are retried after manual work.
  expect(listed).not.toContain('action="/customers/34/remove"');
  expect(listed).toContain('action="/customers/34/revoke"');
  expect(listed).toContain("manuell in ZITADEL klären");
  expect(listed).not.toContain('action="/customers/33/remove"');
  expect(listed).toContain("ohne Entfernungsschutz");
  expect(listed).toContain("anderweitig verknüpft");
  expect(listed).not.toContain('action="/customers/30/remove"');
  // Removed at the provider: no repeat offered.
  expect(listed).not.toContain('action="/customers/35/');
  expect(listed).toContain("Eingeladenes Konto beim Identitätsanbieter nicht mehr vorhanden");
  expect(listed).toContain('maxlength="200"');
  expect((await post("/customers/39/revoke")).status).toBe(303);
  const verified = await post("/customers/36/revoke");
  expect(verified.status).toBe(409);
  const verifiedText = await verified.text();
  expect(verifiedText).toContain("Hinweise auf eine Verifizierung oder die Einrichtung der Anmeldung");
  expect(verifiedText).not.toContain("E-Mail-Adresse");
  expect(verifiedText).toContain("Die Organisation und andere Konten bleiben erhalten");
  expect(verifiedText).toContain('action="/customers/36/remove"');
  expect((await post("/customers/38/remove")).status).toBe(303);
  const foreign = await post("/customers/32/remove");
  expect(foreign.status).toBe(409);
  const foreignText = await foreign.text();
  expect(foreignText).toContain("manuell in ZITADEL");
  expect(foreignText).not.toContain("/customers/32/remove");
  const unguarded = await post("/customers/31/revoke");
  expect(unguarded.status).toBe(409);
  expect(await unguarded.text()).toContain("Aktualisiere das Plugin");
  expect((await customersPanel(config, fetcher, new Request(`${config.origin}/customers/41`, { method: "PUT" }), session, same)).status).toBe(405);
  expect(listed).toContain('href="/customers?before=40"');
  expect((await post("/customers/41/retry")).headers.get("location")).toBe("/customers");
  expect((await post("/customers/41/revoke")).status).toBe(303);
  expect((await post("/customers/40/revoke")).status).toBe(409);
  expect((await post("/customers/x/revoke")).status).toBe(404);
  expect((await customersPanel(config, fetcher, new Request(`${config.origin}/customers?before=x`), session, same)).status).toBe(400);
  // The panel refuses inputs outside the plugin rules before calling Core.
  const invite = (fields: Record<string, string>) => customersPanel(config, fetcher, new Request(`${config.origin}/customers`, {
    method: "POST", headers: { origin: config.origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf: session.csrf, operationKey: "a".repeat(32), name: "Rho AG", slug: "rho", email: "o@rho.example",
      givenName: "R", familyName: "Ho", ...fields }),
  }), session, same);
  expect((await invite({ email: "jörg@rho.example" })).status).toBe(400);
  expect((await invite({ name: "ä".repeat(51) })).status).toBe(400);
  expect(calls).toEqual([
    `GET ${config.coreOrigin}/v1/operator/customer-invitations?before=99`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/42`,
    `POST ${config.coreOrigin}/v1/operator/customer-invitations/42/reconcile`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/39`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/36`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/38?confirm=verified-account`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/32?confirm=verified-account`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/31`,
    `POST ${config.coreOrigin}/v1/operator/customer-invitations/41/retry`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/41`,
    `DELETE ${config.coreOrigin}/v1/operator/customer-invitations/40`,
  ]);
  const { name, email, expectedName, expectedEmail } = limits.normalization;
  expect((await invite({ name, givenName: name, familyName: name, email })).status).toBe(303);
  expect(submitted).toMatchObject({ name: expectedName, givenName: expectedName, familyName: expectedName, email: expectedEmail });
  for (const invalid of limits.emails.invalid) expect((await invite({ email: invalid })).status).toBe(400);
});

test("Panel validation follows the shared plugin limits", () => {
  const base = { name: "Kappa GmbH", email: "owner@kappa.example", givenName: "Kim", familyName: "Kappa" };
  for (const email of limits.emails.valid) expect(validInvitationInput({ ...base, email })).toBe(true);
  for (const email of limits.emails.invalid) expect(validInvitationInput({ ...base, email })).toBe(false);
  for (const name of limits.names.valid) {
    for (const field of ["name", "givenName", "familyName"]) expect(validInvitationInput({ ...base, [field]: name })).toBe(true);
  }
  for (const name of limits.names.invalid) {
    for (const field of ["name", "givenName", "familyName"]) expect(validInvitationInput({ ...base, [field]: name })).toBe(false);
  }
});
