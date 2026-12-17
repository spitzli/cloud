import { expect, test } from "bun:test";
import { now, type ConsoleConfig } from "../console/auth.js";
import { offeringsPanel } from "./offerings.js";

test("Break-glass reveal forwards the step-up ID token and asks for a fresh login otherwise", async () => {
  const config = { origin: "https://operator.example", coreOrigin: "https://core.example" } as ConsoleConfig;
  const session = { accessToken: "access", csrf: "csrf" };
  const sent: Headers[] = [];
  let reply = () => Response.json({ field: "token", value: "plain" });
  const fetcher = (async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers));
    return reply();
  }) as unknown as typeof fetch;
  const reveal = () => new Request("https://operator.example/instances/123/secrets/token/reveal", {
    method: "POST", body: new URLSearchParams({ csrf: "csrf", reason: "support ticket 7" }),
    headers: { origin: "https://operator.example", "content-type": "application/x-www-form-urlencoded" },
  });
  const same = (a: string, b: string) => a === b;

  const missing = await offeringsPanel(config, fetcher, reveal(), session, same);
  expect(missing.status).toBe(403);
  expect(await missing.text()).toContain("/login?next=%2Finstances%2F123");
  expect(sent).toHaveLength(0);

  const fresh = { idToken: "id.token.value", issued: now() };
  const shown = await offeringsPanel(config, fetcher, reveal(), session, same, fresh);
  expect(shown.status).toBe(200);
  expect(sent[0]?.get("x-spitzli-step-up")).toBe("id.token.value");

  reply = () => Response.json({ error: "re-authenticate", code: "reauthenticate" }, { status: 403 });
  const stale = await offeringsPanel(config, fetcher, reveal(), session, same, { ...fresh, issued: now() - 300 });
  expect(stale.status).toBe(403);
  expect(await stale.text()).toContain("Erneut anmelden");

  // A login that just happened and is still refused, or left no storable ID token,
  // explains the cause instead of offering the same login again.
  const rejected = await offeringsPanel(config, fetcher, reveal(), session, same, fresh);
  expect(rejected.status).toBe(403);
  expect(await rejected.text()).toContain("<code>amr</code>");
  for (const problem of ["oversized", "missing"] as const) {
    const before = sent.length;
    const unavailable = await offeringsPanel(config, fetcher, reveal(), session, same, { issued: now(), problem });
    expect(unavailable.status).toBe(403);
    const text = await unavailable.text();
    expect(text).toContain("Eine weitere Anmeldung ändert daran nichts");
    expect(text).not.toContain("/login?next=");
    expect(sent).toHaveLength(before);
  }
});
