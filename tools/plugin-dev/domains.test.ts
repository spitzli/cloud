import { expect, test } from "bun:test";
import { localPage } from "./domains.js";

test("domain reservation verifies locally and a reset discards the project", () => {
  const { claim, list, verify, remove } = localPage("app-domains", "empty")!.actions;
  expect(list!.run({})).toEqual({ items: [] });
  const first = claim!.run(claim!.sample) as { id: string };
  expect(first).toMatchObject({
    id: "9007199254740993", status: "awaiting_dns",
    challenge: { name: "_spitzli-verify.app.example.test", type: "TXT" },
  });
  expect(() => claim!.run({ kind: "custom", hostname: "APP.example.test." })).toThrow("already claimed");
  expect(() => claim!.run({ kind: "custom", hostname: "example.com" })).toThrow("Invalid fixture");
  expect(() => claim!.run({ kind: "managed", slug: "admin" })).toThrow("Invalid fixture");
  expect(verify!.run({ id: first.id })).toEqual({
    id: first.id, hostname: "app.example.test", kind: "custom", status: "routing_pending",
  });
  expect(remove!.run({ id: first.id })).toEqual({ status: 204 });
  expect(list!.run({})).toEqual({ items: [] });
  expect(claim!.run({ kind: "managed", slug: "sample", zone: "site" })).toMatchObject({
    hostname: "sample.spitzli.site.test", kind: "managed",
  });
  expect(localPage("app-domains", "empty")!.actions.list!.run({})).toEqual({ items: [] });
});

test("builder fixture accepts a full commit and loopback repository only", () => {
  const { sample, run } = localPage("buildkit", "populated")!.actions.build!;
  const result = run(sample) as { commit: string; image: string };
  expect(result.commit).toBe(sample.commit as string);
  expect(result.image).toMatch(/^localhost:5000\/demo@sha256:[a-f0-9]{64}$/);
  expect(run(sample)).toEqual(result);
  expect(() => run({ ...sample, repository: "https://example.test/repo.git" })).toThrow("Invalid fixture");
  expect(() => run({ ...sample, commit: "main" })).toThrow("Invalid fixture");
  expect(() => run({ ...sample, image_repository: "registry.example.test/other" })).toThrow("Invalid fixture");
});

test("runner v2 checks generation, advances deterministic stages, blocks stale apply and confirms removal", () => {
  const { apply, delete: remove } = localPage("dedicated-vm", "empty")!.actions;
  const req = apply!.sample;
  const put = () => apply!.run(req);
  expect(apply!.run({ ...req, generation: 1 })).toEqual({ status: 400 });
  expect(apply!.run({ ...req, deploy: { engine: "unsupported" } })).toEqual({ status: 422 });
  expect(() => apply!.run({ ...req, values_token: "do-not-store" })).toThrow("Invalid fixture");
  for (const progress of ["server", "dns", "deploy", "health"]) {
    expect(put()).toMatchObject({ status: 202, body: { progress } });
  }
  expect(put()).toEqual({ status: 200, headers: { "x-spitzli-generation": "2" } });
  expect(put()).toMatchObject({ status: 200 });
  expect(apply!.run({ ...req, generation: 1,
    headers: { "x-request-id": "demo-request", "idempotency-key": "9007199254740993-1" } })).toEqual({ status: 409 });
  for (const progress of ["dns_removal", "server_removal", "storage_removal"]) {
    expect(remove!.run(req)).toMatchObject({ status: 202, body: { progress } });
  }
  const done = remove!.run(req);
  expect(done).toMatchObject({ status: 204, headers: { "x-spitzli-report": '{"dns":"absent","server":"absent","storage":"absent"}' } });
  expect(remove!.run(req)).toEqual(done);
  expect(put()).toEqual({ status: 409 });
});

test("all local writes honor read-only mode", () => {
  expect(localPage("hetzner", "empty")).toBeUndefined();
  for (const name of ["app-domains", "buildkit", "dedicated-vm"]) {
    for (const [action, { run, sample }] of Object.entries(localPage(name, "read-only")!.actions)) {
      if (action === "list") expect(run(sample)).toHaveProperty("items");
      else expect(() => run(sample)).toThrow("Read-only");
    }
  }
});
