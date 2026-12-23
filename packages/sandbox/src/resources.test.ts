import { test, expect } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { Dns } from "@spitzli/cloudflare";
import { Buckets } from "@spitzli/r2";
import { IdentityProvider } from "@spitzli/zitadel";
import { resources } from "./resources.js";

const scope = { installationId: "9007199254740993" };
const elsewhere = { installationId: "9007199254740992" };
function clients(scenario = "populated") {
  const fixtures = resources("cloudflare", scenario);
  const transport = createRouterTransport(router => {
    router.service(Dns, fixtures.Dns);
    router.service(Buckets, resources("r2", scenario).Buckets);
    router.service(IdentityProvider, fixtures.IdentityProvider);
  });
  return { dns: createClient(Dns, transport), storage: createClient(Buckets, transport), auth: createClient(IdentityProvider, transport) };
}
async function rejects(call: Promise<unknown>, code: Code) {
  const error: unknown = await call.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectError);
  expect((error as ConnectError).code).toBe(code);
}

test("DNS records and addresses are scoped by installation and host label, tunnels stay unavailable", async () => {
  const { dns } = clients();
  expect((await dns.inspect({})).features).toContain("proxy");
  expect((await dns.listRecords(scope)).records).toHaveLength(1);
  const req = { ...scope, hostLabel: "demo", name: "blog", type: "CNAME", content: "www.example.test" };
  const initial = await dns.ensureRecord(req);
  expect((await dns.ensureRecord({ ...req, ttl: 500 })).externalId).toBe(initial.externalId);
  expect((await dns.listRecords({ ...scope, hostLabel: "demo" })).records[0]?.ttl).toBe(500);
  expect((await dns.listRecords(elsewhere)).records).toHaveLength(0);
  expect((await dns.deleteRecord(req)).records).toHaveLength(0);
  const address = await dns.ensureAddress({ ...scope, publicIpv4: "192.0.2.7" });
  expect(address.hostname).toEndWith(".example.test");
  expect((await dns.deleteAddress(elsewhere)).removed).toBeFalse();
  expect((await dns.deleteAddress(scope)).removed).toBeTrue();
  await rejects(dns.ensureTunnel(scope), Code.Unimplemented);
});

test("R2 bucket creation and deletion are idempotent and credentials are unavailable", async () => {
  const { storage } = clients("empty");
  expect((await storage.inspect({})).features).toEqual(["buckets"]);
  expect((await storage.listBuckets(scope)).buckets).toHaveLength(0);
  const req = { ...scope, name: "media" };
  const created = await storage.ensureBucket(req);
  expect(await storage.ensureBucket(req)).toEqual(created);
  expect((await storage.deleteBucket({ ...req, ...elsewhere })).buckets).toHaveLength(0);
  expect((await storage.listBuckets(scope)).buckets).toEqual([created]);
  await rejects(storage.createCredential(req), Code.Unimplemented);
  expect((await storage.deleteBucket(req)).buckets).toHaveLength(0);
  expect((await storage.deleteBucket(req)).buckets).toHaveLength(0);
  expect((await clients().storage.listBuckets(scope)).buckets).toHaveLength(1);
});

test("ZITADEL directory paging, organization reconciliation, scoped groups and no external invitations", async () => {
  const { auth } = clients();
  const request = { name: "Acme", provisioningKey: "dev-001" };
  const added = await auth.ensureOrganization(request);
  expect(await auth.ensureOrganization(request)).toEqual(added);
  await rejects(auth.ensureOrganization({ ...request, name: "Changed" }), Code.AlreadyExists);
  const { nextCursor, organizations } = await auth.listOrganizations({ page: { limit: 1 } });
  expect((await auth.listOrganizations({ page: { cursor: nextCursor } })).organizations).toEqual([added]);
  const organizationId = organizations[0]!.externalId;
  expect((await auth.getOrganization({ externalId: organizationId })).name).toBe("Example");
  const groupId = (await auth.listOrganizationGroups({ organizationId })).groups[0]!.externalId;
  const member = (await auth.listOrganizationMembers({ organizationId })).members[0]!;
  expect(await auth.getAccount({ subject: member.subject })).toEqual(member);
  expect((await auth.listGroupMembers({ organizationId, groupId })).members).toEqual([member]);
  await rejects(auth.listGroupMembers({ organizationId: added.externalId, groupId }), Code.NotFound);
  await rejects(auth.inviteOrganizationAccount({ sendInvitation: true }), Code.Unimplemented);
  expect((await clients("empty").auth.listOrganizations({})).organizations).toHaveLength(0);
});

test("ZITADEL settings are filtered, inherit instance defaults and reject stale edits", async () => {
  const { auth } = clients();
  const key = { scope: scope.installationId, group: "login" };
  const decode = (response: { json: Uint8Array }) => JSON.parse(new TextDecoder().decode(response.json)) as {
    revision: string; settings: { forceMfa: boolean }; inherited: boolean;
  };
  const before = decode(await auth.readSetting(key));
  expect(before.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(before.inherited).toBeTrue();
  const patch = { key, expectedRevision: before.revision, patchJson: new TextEncoder().encode('{"forceMfa":true}') };
  await rejects(auth.changeSetting({ ...patch, patchJson: new TextEncoder().encode('{"secret":"invalid"}') }), Code.InvalidArgument);
  const changed = decode(await auth.changeSetting(patch));
  expect(changed.settings.forceMfa).toBeTrue();
  await rejects(auth.changeSetting(patch), Code.FailedPrecondition);
  expect(decode(await auth.changeSetting({ key, expectedRevision: changed.revision, reset: true }))).toEqual(before);
});
