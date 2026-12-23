import assert from "node:assert/strict";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { VirtualMachines, VmState } from "@spitzli/hetzner";
import { nativeHetzner } from "./bridge.ts";

await assert.rejects(nativeHetzner("production"), /Native Hetzner scenarios/);
const server = await nativeHetzner("lost-create");
const transport = createRouterTransport(router => router.service(VirtualMachines, server.implementation));
const client = createClient(VirtualMachines, transport);
const request = { installationId: "9007199254740993" };
const code = expected => error => error instanceof ConnectError && error.code === expected;
try {
  assert.equal((await client.inspect({})).reachable, true);
  assert.equal((await client.listProfiles({})).defaultProfile, "small");
  await assert.rejects(client.observe({ installationId: "9007199254740992" }), code(Code.NotFound));
  await assert.rejects(client.ensure({ ...request, sshHostPrivateKey: "rejected" }), code(Code.InvalidArgument));
  assert.equal((await client.observe(request)).state, VmState.ABSENT);
  const created = await client.ensure({ ...request, profile: "small" });
  assert.equal(created.state, VmState.RUNNING);
  assert.equal((await client.observe(request)).externalId, created.externalId);
  assert.equal((await client.delete(request)).state, VmState.ABSENT);
} finally {
  server.close();
}
await assert.rejects(client.inspect({}), code(Code.Unavailable));
console.log("Connect to Rust integration passed.");
