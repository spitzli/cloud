import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { AddressRecordSchema, RecordSchema, type AddressRecord, type Dns, type Record as DnsRecord } from "@spitzli/cloudflare";
import { BucketSchema, type Bucket, type Buckets } from "@spitzli/r2";
import { ExternalOrganizationSchema, type ExternalOrganization, type IdentityProvider, type SettingKey } from "@spitzli/zitadel";

const seed = "9007199254740993";
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function fail(code: Code, message: string): never {
  throw new ConnectError(message, code);
}
function key(...parts: string[]) {
  return JSON.stringify(parts);
}

function dns(provider: string, populated: boolean): Partial<ServiceImpl<typeof Dns>> {
  const addresses = new Map<string, AddressRecord>();
  const zones = new Map<string, Map<string, DnsRecord>>();
  const proxy = provider === "cloudflare";
  let serial = 0;
  function zone(id: string, host: string) {
    const scope = key(id, host);
    if (!zones.has(scope)) zones.set(scope, new Map());
    return zones.get(scope)!;
  }
  if (populated) {
    zone(seed, "").set(key("www", "A"), create(RecordSchema, {
      externalId: String(++serial), name: "www", type: "A", content: "192.0.2.10", ttl: 300,
    }));
  }
  function checkProxy(proxied: boolean) {
    if (proxied && !proxy) fail(Code.FailedPrecondition, "Proxy support is disabled.");
  }
  return {
    inspect() {
      return { provider, reachable: true, features: proxy ? ["address", "records", "proxy"] : ["address", "records"] };
    },
    ensureAddress({ installationId, hostLabel, publicIpv4, publicIpv6, proxied }) {
      checkProxy(proxied);
      if ((hostLabel && !label.test(hostLabel)) || !publicIpv4) fail(Code.InvalidArgument, "Invalid address.");
      const scope = key(installationId, hostLabel);
      const hostname = (hostLabel || "vm-" + installationId) + ".example.test";
      const externalId = addresses.get(scope)?.externalId ?? String(++serial);
      const address = create(AddressRecordSchema, { externalId, hostname, publicIpv4, publicIpv6, proxied });
      addresses.set(scope, address);
      return address;
    },
    deleteAddress({ installationId, hostLabel }) {
      return { removed: addresses.delete(key(installationId, hostLabel)) };
    },
    ensureRecord({ installationId, hostLabel, name, type, content, ttl, priority, proxied }) {
      checkProxy(proxied);
      if (!content || !["A", "AAAA", "CNAME", "TXT", "MX", "CAA", "SRV"].includes(type))
        fail(Code.InvalidArgument, "Invalid record type or content.");
      const records = zone(installationId, hostLabel);
      const id = key(name, type);
      const externalId = records.get(id)?.externalId ?? String(++serial);
      const record = create(RecordSchema, { externalId, name, type, content, ttl, priority, proxied });
      records.set(id, record);
      return record;
    },
    listRecords({ installationId, hostLabel }) {
      return { records: [...zone(installationId, hostLabel).values()] };
    },
    deleteRecord({ installationId, hostLabel, name, type }) {
      const records = zone(installationId, hostLabel);
      records.delete(key(name, type));
      return { records: [...records.values()] };
    },
  };
}

function buckets(provider: string, populated: boolean): Partial<ServiceImpl<typeof Buckets>> {
  const storage = new Map<string, Map<string, Bucket>>();
  function forInstallation(id: string) {
    if (!storage.has(id)) storage.set(id, new Map());
    return storage.get(id)!;
  }
  function ensure(installationId: string, name: string) {
    const bucket = "dev-" + installationId + "-" + name;
    if (!label.test(name) || bucket.length > 63) fail(Code.InvalidArgument, "Invalid bucket name.");
    const entries = forInstallation(installationId);
    if (!entries.has(name)) entries.set(name, create(BucketSchema, {
      bucket, name, endpoint: "https://s3.example.test", location: "eu",
    }));
    return entries.get(name)!;
  }
  if (populated) ensure(seed, "media");
  return {
    inspect() { return { provider, reachable: true, features: ["buckets"] }; },
    ensureBucket({ installationId, name }) { return ensure(installationId, name); },
    listBuckets({ installationId }) { return { buckets: [...forInstallation(installationId).values()] }; },
    deleteBucket({ installationId, name }) {
      const entries = forInstallation(installationId);
      entries.delete(name);
      return { buckets: [...entries.values()] };
    },
  };
}

const groups: { id: string; title: string; defaults: Record<string, boolean | number> }[] = [
  { id: "login", title: "Sign-in", defaults: { allowUsernamePassword: true, allowRegister: false, forceMfa: false } },
  { id: "password", title: "Password rules", defaults: { minLength: 12, hasUppercase: true, hasLowercase: true, hasNumber: true, hasSymbol: false } },
];
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function page<T>(all: T[], request?: { limit: number; cursor: string }) {
  const offset = Number(request?.cursor || 0);
  const limit = Math.min(request?.limit || 20, 100);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > all.length) fail(Code.InvalidArgument, "Invalid page cursor.");
  return { items: all.slice(offset, offset + limit), nextCursor: offset + limit < all.length ? String(offset + limit) : "" };
}

function identity(populated: boolean): Partial<ServiceImpl<typeof IdentityProvider>> {
  const orgs = new Map<string, ExternalOrganization>();
  const provisioned = new Map<string, ExternalOrganization>();
  const member = { subject: "9007199254740994", email: "alex@example.test", displayName: "Alex Example", emailVerified: true, active: true };
  const team = { externalId: "9007199254740995", name: "Developers" };
  if (populated) orgs.set(seed, create(ExternalOrganizationSchema, {
    externalId: seed, name: "Example", active: true, primaryDomain: "example.test",
  }));
  function org(id: string) {
    return orgs.get(id) ?? fail(Code.NotFound, "Unknown organization.");
  }
  const overrides = new Map<string, Record<string, boolean | number>>();
  function selection(input: SettingKey | undefined) {
    if (!input || input.variant || input.locale) fail(Code.InvalidArgument, "Invalid setting key.");
    if (input.scope !== "instance") org(input.scope);
    const group = groups.find(g => g.id === input.group) ?? fail(Code.NotFound, "Unknown setting group.");
    const address = key(input.scope, group.id);
    const inherited = input.scope !== "instance" && !overrides.has(address);
    const settings = overrides.get(address) ?? overrides.get(key("instance", group.id)) ?? group.defaults;
    return { address, inherited, settings, group, canReset: !inherited && input.scope !== "instance" };
  }
  async function snapshot(view: ReturnType<typeof selection>) {
    const { address, inherited, settings, group } = view;
    const hash = await crypto.subtle.digest("SHA-256", json([address, inherited, settings]));
    const revision = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, "0")).join("");
    const fields = Object.entries(group.defaults).map(([field, value]) => ({ key: field, kind: typeof value, label: field }));
    return { revision, settings, inherited, can_reset: view.canReset, fields, label: group.title };
  }
  return {
    describe() {
      return {
        contract: "spitzli.provider.identity.v1.IdentityProvider", name: "ZITADEL", oidcIssuer: "https://identity.example.test",
        capabilities: { administration: true, organizations: true, organizationProvisioning: true, directoryMembers: true,
          directoryGroups: true, directoryGroupMembers: true, directoryAccounts: true },
      };
    },
    catalog() {
      return { json: json({ instanceSettings: true, languages: ["en", "de"],
        organizations: [...orgs.values()].map(({ externalId, name }) => ({ id: externalId, name })),
        groups: groups.map(({ id, title }) => ({ id, title, instance_only: false, locale: false, variants: [] })),
      }) };
    },
    async readSetting(input) { return { json: json(await snapshot(selection(input))) }; },
    async changeSetting({ key: input, expectedRevision, reset, patchJson }) {
      const view = selection(input);
      const current = await snapshot(view);
      if (current.revision !== expectedRevision || selection(input).settings !== view.settings)
        fail(Code.FailedPrecondition, "Setting revision has changed.");
      if (reset) {
        if (!current.can_reset || patchJson.length) fail(Code.InvalidArgument, "Invalid reset.");
        overrides.delete(view.address);
      } else {
        let patch: unknown;
        try { patch = JSON.parse(new TextDecoder().decode(patchJson)); }
        catch { fail(Code.InvalidArgument, "Invalid settings patch."); }
        if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length)
          fail(Code.InvalidArgument, "A settings object is required.");
        const defaults: Record<string, unknown> = view.group.defaults;
        const values: Record<string, boolean | number> = { ...view.settings };
        for (const [field, value] of Object.entries(patch)) {
          if (!Object.hasOwn(defaults, field) || typeof value !== typeof defaults[field] ||
            !(typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)))
            fail(Code.InvalidArgument, "Invalid setting field or value.");
          values[field] = value;
        }
        overrides.set(view.address, values);
      }
      return { json: json(await snapshot(selection(input))) };
    },
    listOrganizations({ page: request }) {
      const { items, nextCursor } = page([...orgs.values()], request);
      return { organizations: items, nextCursor };
    },
    getOrganization({ externalId }) { return org(externalId); },
    ensureOrganization({ provisioningKey, name }) {
      if (!provisioningKey || !name.trim()) fail(Code.InvalidArgument, "A provisioning key and name are required.");
      const existing = provisioned.get(provisioningKey);
      if (existing && existing.name !== name) fail(Code.AlreadyExists, "Provisioning key already used.");
      if (existing) return existing;
      const externalId = String(9007199254741000n + BigInt(orgs.size));
      const created = create(ExternalOrganizationSchema, { externalId, name, active: true, primaryDomain: externalId + ".example.test" });
      orgs.set(externalId, created);
      provisioned.set(provisioningKey, created);
      return created;
    },
    getAccount({ subject }) {
      if (!populated || subject !== member.subject) fail(Code.NotFound, "Unknown account.");
      return member;
    },
    listOrganizationMembers({ organizationId, page: request }) {
      const { items, nextCursor } = page(org(organizationId).externalId === seed ? [member] : [], request);
      return { members: items, nextCursor };
    },
    listOrganizationGroups({ organizationId, page: request }) {
      const { items, nextCursor } = page(org(organizationId).externalId === seed ? [team] : [], request);
      return { groups: items, nextCursor };
    },
    listGroupMembers({ organizationId, groupId, page: request }) {
      if (org(organizationId).externalId !== seed || groupId !== team.externalId) fail(Code.NotFound, "Unknown group.");
      const { items, nextCursor } = page([member], request);
      return { members: items, nextCursor };
    },
  };
}

export function resources(id: string, scenario: string) {
  const populated = scenario !== "empty";
  return { Dns: dns(id, populated), Buckets: buckets(id, populated), IdentityProvider: identity(populated) };
}
