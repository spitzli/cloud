// Rebuild a known fixture with one modified source. No changes to the developer checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { VirtualMachines } from "@spitzli/hetzner";
import { nativeHetzner } from "./bridge.ts";

const root = resolve(import.meta.dirname, "../..");
const cached = resolve(root, ".sandbox/cloud-plugin-hetzner");
const source = existsSync(cached) ? cached : resolve(root, "../cloud-plugin-hetzner");
const fixture = mkdtempSync(resolve(tmpdir(), "hetzner-watch-test-"));
const runtime = [];
async function launch() {
  const instance = await nativeHetzner("empty", fixture);
  runtime.push(instance);
  return createClient(VirtualMachines, createRouterTransport(router =>
    router.service(VirtualMachines, instance.implementation)));
}
try {
  const revision = readFileSync(resolve(import.meta.dirname, "run.py"), "utf8")
    .match(/^REVISION = "([a-f0-9]{40})"$/m)?.[1];
  assert.ok(revision);
  const env = { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  const input = execFileSync("git", ["--no-replace-objects", "-C", source, "archive", "--format=tar",
    revision, "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src"], { env });
  execFileSync("tar", ["-x", "-C", fixture], { env, input });
  const path = resolve(fixture, "src/hetzner.rs");
  const original = readFileSync(path, "utf8");
  const edit = label => original.replace('provider: "hetzner".into()', 'provider: "' + label + '".into()');
  assert.notEqual(edit("first"), original);
  writeFileSync(path, edit("first"));
  const first = await launch();
  assert.equal((await first.inspect({})).provider, "first");
  const failed = /Native sandbox failed to rebuild/;
  console.log("The next two builds must fail (invalid Rust and a linked source).");
  writeFileSync(path, original + '\ncompile_error!("expected sandbox rebuild failure");\n');
  await assert.rejects(launch(), failed);
  assert.equal((await first.inspect({})).provider, "first");
  writeFileSync(path, edit("recovered"));
  const link = resolve(fixture, "src/link.rs");
  symlinkSync("hetzner.rs", link);
  await assert.rejects(launch(), failed);
  rmSync(link);
  const recovered = await launch();
  assert.equal((await recovered.inspect({})).provider, "recovered");
  assert.equal((await first.inspect({})).provider, "first");
  assert.equal(readFileSync(path, "utf8"), edit("recovered"));
  console.log("Trusted Rust edit, failed rebuild, source restrictions and recovery verified.");
} finally {
  for (const instance of runtime) instance.close();
  rmSync(fixture, {recursive:true, force:true});
}
