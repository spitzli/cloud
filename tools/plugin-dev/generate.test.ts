import { test, expect } from "bun:test";
import { rejects } from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import { regenerate } from "./generate.mjs";

test("the watcher updates only verified artifacts and preserves a working SDK across failures", async () => {
  const root = resolve(import.meta.dir, "../..");
  const dir = mkdtempSync(join(tmpdir(), "plugin-watch-test-"));
  const file = (name:string) => join(dir,name);
  const bytes = (name:string) => readFileSync(file(name));
  const vm = "contracts/spitzli/provider/vm/v1/vm.proto";
  const stripe = "contracts/spitzli/stripe/v1/stripe.proto";
  const js = "packages/providers/hetzner/spitzli/provider/vm/v1/vm_pb.js";
  const types = js.slice(0,-3) + ".d.ts";
  const rust = "sdk/rust/hetzner/descriptor.bin";
  const other = "packages/providers/stripe/node.js";
  try {
    for (const name of ["buf.yaml","contracts","sdk/version.json","LICENSES/Apache-2.0.txt","NOTICE",
      "tools/plugin-sdks.mjs","tools/plugin-rust-sdks.mjs","tools/plugin-validators.mjs","package.json",
      "packages/plugin/package.json","packages/sandbox/package.json","packages/sandbox/src/services.ts",
      "packages/sandbox/src/validators.d.ts","packages/sandbox/src/validators.js","packages/providers","sdk/rust"]) {
      cpSync(join(root,name),file(name),{recursive:true,filter:path=>!["target","node_modules"].includes(basename(path))});
    }
    symlinkSync(join(root,"node_modules"),file("node_modules"),"dir");
    writeFileSync(file("bun.lock"),"do not update dependencies");
    const lock=bytes("sdk/rust/Cargo.lock");
    const original = bytes(vm).toString();
    const before = [js,types,rust].map(bytes);
    const untouched = statSync(file(other)).mtimeMs;
    expect(await regenerate(dir)).toEqual({changed:[]});

    const update = original.replace("message CatalogRequest {}", "message CatalogRequest { string watch_filter = 21; }");
    writeFileSync(file(vm), update);
    const {changed}=await regenerate(dir);
    expect(changed).toContain(js);
    expect(changed).toContain(types);
    expect(changed).toContain(rust);
    expect(bytes(types).toString()).toContain("watchFilter");
    expect(bytes(rust).equals(before[2]!)).toBeFalse();
    expect(statSync(file(other)).mtimeMs).toBe(untouched);

    const good = [js,types,rust].map(bytes);
    writeFileSync(file(vm), update + "\nmessage Broken {\n");
    await rejects(regenerate(dir),/Buf lint failed/);
    expect([js,types,rust].map(bytes)).toEqual(good);

    writeFileSync(file(vm), original);
    const pinned = bytes(stripe);
    writeFileSync(file(stripe),pinned.toString()+"\n// Unreviewed fixture edit\n");
    await rejects(regenerate(dir),/Stripe contract differs/);
    expect([js,types,rust].map(bytes)).toEqual(good);
    writeFileSync(file(stripe),pinned);
    await regenerate(dir);
    expect([js,types,rust].map(bytes)).toEqual(before);

    // One manually edited artifact prevents all writes, even for the other aliases.
    writeFileSync(file(vm),update);
    writeFileSync(file(types),"keep my draft");
    await rejects(regenerate(dir),/Cannot verify local SDK output/);
    expect(bytes(types).toString()).toBe("keep my draft");
    expect(bytes(js)).toEqual(before[0]!);
    expect(bytes(rust)).toEqual(before[2]!);
    expect(bytes("bun.lock").toString()).toBe("do not update dependencies");
    expect(bytes("sdk/rust/Cargo.lock")).toEqual(lock);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}, 60000);
