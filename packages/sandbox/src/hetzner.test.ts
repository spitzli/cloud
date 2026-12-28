import { expect, test } from "bun:test";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { PowerAction, VirtualMachines, VmState } from "@spitzli/hetzner";
import { hetzner } from "./hetzner.js";

const first = { installationId: "9007199254740993" };
const second = { installationId: "9007199254740992" };
function client(scenario = "populated") {
  return createClient(VirtualMachines, createRouterTransport(router => router.service(VirtualMachines, hetzner(scenario))));
}
async function rejects(call: Promise<unknown>, code: Code) {
  const error: unknown = await call.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConnectError);
  expect((error as ConnectError).code).toBe(code);
}

test("Hetzner scenarios isolate installations and expose a synthetic catalog without requiring credentials", async () => {
  const a = client("empty");
  const b = client();
  expect((await a.observe(first)).state).toBe(VmState.ABSENT);
  const catalog = await a.listProfiles({});
  expect(catalog.profiles.map(p => p.serverType)).toContain("cax11");
  const arm = await a.ensure({ ...first, profile: "arm", sshHostPrivateKey: "ignored-fixture" });
  expect(arm.location).toBe("hel1");
  expect(JSON.stringify(arm)).not.toContain("ignored-fixture");
  expect(await a.ensure(first)).toEqual(arm);
  expect((await a.observe(second)).state).toBe(VmState.ABSENT);
  expect((await b.observe(first)).profile).toBe(catalog.defaultProfile);
  expect((await a.observe({ installationId: "97bddc7b-12aa-447e-9fd8-682ee6374b59" })).state).toBe(VmState.ABSENT);
  await rejects(a.observe({ installationId: "0" }), Code.InvalidArgument);
  await rejects(a.ensure({ ...second, profile: "unknown" }), Code.InvalidArgument);
  expect((await client("provisioning").observe(first)).state).toBe(VmState.PROVISIONING);
  const offline = client("unavailable");
  expect((await offline.inspect({})).reachable).toBeFalse();
  await rejects(offline.listProfiles({}), Code.Unavailable);
  await rejects(offline.ensure(first), Code.Unavailable);
});

test("VM mutations honor power, disk, region and protection constraints", async () => {
  const vm = client();
  await rejects(vm.resize({ ...first, profile: "medium" }), Code.FailedPrecondition);
  await rejects(vm.power(first), Code.InvalidArgument);
  expect((await vm.power({ ...first, action: PowerAction.SHUTDOWN })).state).toBe(VmState.STOPPED);
  await rejects(vm.resize({ ...first, profile: "arm" }), Code.FailedPrecondition);
  expect((await vm.resize({ ...first, profile: "medium", upgradeDisk: true })).profile).toBe("medium");
  await rejects(vm.resize({ ...first, profile: "small" }), Code.FailedPrecondition);
  expect((await vm.power({ ...first, action: PowerAction.START })).state).toBe(VmState.RUNNING);
  await rejects(vm.setProtection({ ...first, delete: true }), Code.InvalidArgument);
  await vm.setProtection({ ...first, delete: true, rebuild: true });
  await rejects(vm.delete(first), Code.FailedPrecondition);
  expect((await vm.observe(first)).deleteProtected).toBeTrue();
  await vm.setProtection(first);
  expect((await vm.delete(first)).state).toBe(VmState.ABSENT);
  expect((await vm.delete(first)).state).toBe(VmState.ABSENT);
  await rejects(vm.power({ ...first, action: PowerAction.START }), Code.NotFound);
});

test("snapshot and backup operations cannot affect another installation", async () => {
  const vm = client();
  await vm.ensure(second);
  const { snapshotId } = await vm.createSnapshot({ ...first, description: "Before update" });
  await vm.setBackups({ ...first, enabled: true });
  await vm.setBackups({ ...first, enabled: true });
  expect((await vm.listSnapshots(first)).snapshots.map(s => s.kind)).toEqual(["snapshot", "backup"]);
  await rejects(vm.restoreSnapshot({ ...second, snapshotId }), Code.NotFound);
  await rejects(vm.deleteSnapshot({ ...second, snapshotId }), Code.NotFound);
  await vm.setProtection({ ...first, delete: true, rebuild: true });
  await rejects(vm.restoreSnapshot({ ...first, snapshotId }), Code.FailedPrecondition);
  await vm.setProtection(first);
  await vm.setBackups(first);
  expect((await vm.restoreSnapshot({ ...first, snapshotId })).state).toBe(VmState.RUNNING);
  expect((await vm.deleteSnapshot({ ...first, snapshotId })).snapshots).toHaveLength(0);
});

test("volumes grow in place, firewall rules are replaced and metrics have a bounded window", async () => {
  const vm = client();
  const data = { ...first, name: "data" };
  await rejects(vm.ensureVolume({ ...data, sizeGb: 9 }), Code.InvalidArgument);
  const volume = await vm.ensureVolume({ ...data, sizeGb: 20 });
  expect((await vm.ensureVolume({ ...data, sizeGb: 30 })).externalId).toBe(volume.externalId);
  expect((await vm.ensureVolume({ ...data, sizeGb: 10 })).sizeGb).toBe(30);
  expect((await vm.listVolumes(first)).volumes).toHaveLength(1);
  expect((await vm.deleteVolume(data)).volumes).toHaveLength(0);
  const rule = { direction: "in", protocol: "tcp", port: "443", addresses: ["192.0.2.0/24"] };
  await rejects(vm.setFirewall({ ...first, rules: [{ ...rule, addresses: ["192.0.2.0/33"] }] }), Code.InvalidArgument);
  const fw = await vm.setFirewall({ ...first, rules: [rule] });
  expect(fw.rules[0]?.port).toBe("443");
  await rejects(vm.setFirewall({ ...first, rules: [{ ...rule, port: "9000-20" }] }), Code.InvalidArgument);
  expect((await vm.setFirewall({ ...first, rules: [{ ...rule, port: "80" }] })).externalId).toBe(fw.externalId);
  expect((await vm.setFirewall(first)).rules).toHaveLength(0);
  await rejects(vm.readMetrics({ ...first, kind: "cpu", windowSeconds: 30 * 86400 + 1 }), Code.InvalidArgument);
  const { series } = await vm.readMetrics({ ...first, kind: "cpu", windowSeconds: 3600 });
  expect(series[0]!.timestamps).toHaveLength(61);
  expect(series[0]!.values).toHaveLength(61);
});
