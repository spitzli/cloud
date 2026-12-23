// Dev-only. Run the existing generators against a stable input snapshot.
// No package installation, Cargo update, or publication belongs in a file watcher.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const manifests = ["packages/plugin/package.json", "packages/sandbox/package.json"];
const inputs = ["buf.yaml", "package.json", "sdk/version.json", "LICENSES/Apache-2.0.txt", "NOTICE",
  "tools/plugin-sdks.mjs", "tools/plugin-rust-sdks.mjs", "tools/plugin-validators.mjs", ...manifests];
const outputs = ["packages/providers", "sdk/rust", "packages/sandbox/src"];
const previous = new Map();
const manual = "Review the changes and run bun run plugins:generate manually.";

function files(root, directory) {
  return readdirSync(join(root, directory), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => relative(root, join(entry.parentPath, entry.name)));
}

function sourceFiles(root) {
  return inputs.concat(files(root, "contracts").filter(path => path.endsWith(".proto") ||
    path === "contracts/spitzli/billing/v1/requests.json"));
}

function read(root, name) {
  const path = resolve(root, name);
  if (!existsSync(path)) throw Error("Missing " + name + ". " + manual);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error("Expected a regular file: " + name);
  return readFileSync(path);
}

async function command(cwd, executable, args, label) {
  try {
    await run(executable, args, {cwd, timeout: 60000, maxBuffer: 8 * 1024 * 1024});
  } catch (error) {
    const message = (error.stderr || error.stdout || error.message).trim().replaceAll(cwd + "/", "");
    throw Error(label + " failed\n" + message.slice(0, 2048));
  }
}

// Verify the staged module graph in a fresh process. This checks both entry
// points and every RPC against the matching Rust input without populating the
// dev server's import cache or contacting a registry.
const verify = `
import { readFileSync } from "node:fs";
import { fromBinary } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
const json = path => JSON.parse(readFileSync(path, "utf8"));
for (const [id, names] of Object.entries(json("packages/providers/catalog.json"))) {
  const base = "./packages/providers/" + id + "/";
  const pkg = json(base + "package.json");
  const browser = await import(base + pkg.exports["."].default);
  const node = await import(base + pkg.exports["./node"].default);
  const rust = fromBinary(FileDescriptorSetSchema, readFileSync("sdk/rust/" + id + "/descriptor.bin"));
  const expected = rust.file.flatMap(f => f.service.flatMap(s => s.method.map(m => f.package + "." + s.name + "/" + m.name)));
  const actual = names.flatMap(n => browser[n].methods.map(m => browser[n].typeName + "/" + m.name));
  if (typeof node.createClients !== "function" || JSON.stringify(expected.sort()) !== JSON.stringify(actual.sort()))
    throw Error("Inconsistent generated services for " + id);
}
`;

async function safeChanges(root, stage) {
  const changes = [];
  const expected=new Set([...manifests, ...outputs.flatMap(dir => files(stage, dir))]);
  if(existsSync(join(root,".git"))){
    const {stdout}=await run("git",["ls-files","-z","--","packages/providers","sdk/rust"],{cwd:root});
    for(const name of stdout.split("\0")){
      if(name&&name!=="sdk/rust/Cargo.lock"&&!expected.has(name))
        throw Error("Stale generated file: "+name+". "+manual);
    }
  }
  for (const name of expected) {
    const next = read(stage, name);
    const before = read(root, name);
    if (before.equals(next)) {
      previous.set(join(root,name), before);
      continue;
    }
    if (name.endsWith("package.json") || name.endsWith("Cargo.toml")) {
      throw Error("Dependency or package layout changed in " + name + ". " + manual);
    }
    const path = join(root, name);
    changes.push({name, path, next, before});
  }
  // Accept our own earlier writes, including a change back to HEAD. Other
  // modified or untracked artifacts need a deliberate manual reconciliation.
  const unknown = changes.filter(c => !previous.get(c.path)?.equals(c.before)).map(c => c.name);
  if (unknown.length) {
    // A caller can use a disposable, unversioned checkout after a good baseline.
    if (!existsSync(join(root, ".git"))) {
      throw Error("Cannot verify local SDK output: " + unknown[0] + ". " + manual);
    }
    await command(root, "git", ["ls-files", "--error-unmatch", "--", ...unknown], "Checking tracked SDK outputs");
    const {stdout} = await run("git", ["diff", "--name-only", "-z", "HEAD", "--", ...unknown], {cwd:root});
    if (stdout) throw Error("SDK output has local changes: " + stdout.split("\0")[0] + ". " + manual);
  }
  return changes;
}

function apply(root, changes) {
  const committed = [];
  function replace(path, data) {
    const temp = path + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, data, {flag:"wx", mode:lstatSync(path).mode});
      renameSync(temp, path);
    } finally {
      if (existsSync(temp)) rmSync(temp);
    }
  }
  try {
    for (const change of changes) {
      const {path, name, before, next} = change;
      if (!read(root, name).equals(before)) throw Error("SDK output changed during generation: " + name);
      replace(path, next);
      committed.push(change);
    }
  } catch (error) {
    for (const {path, before, next} of committed.reverse()) {
      if (readFileSync(path).equals(next)) replace(path, before);
    }
    throw error;
  }
  for (const {path, next} of changes) previous.set(path, next);
}

export async function regenerate(directory = process.cwd()) {
  const root = realpathSync(directory);
  const stage = mkdtempSync(join(tmpdir(), "spitzli-watch-"));
  try {
    const sources = new Map(sourceFiles(root).map(name => [name, read(root, name)]));
    for (const [name, contents] of sources) {
      mkdirSync(dirname(join(stage, name)), {recursive:true});
      writeFileSync(join(stage, name), contents);
    }
    symlinkSync(join(root, "node_modules"), join(stage, "node_modules"), "dir");
    mkdirSync(join(stage, "packages/providers"), {recursive:true});
    await command(stage, "bun", ["--no-env-file", "node_modules/.bin/buf", "lint"], "Buf lint");
    await command(stage, "bun", ["--no-env-file", "tools/plugin-sdks.mjs"], "Connect SDK generation");
    await command(stage, "bun", ["--no-env-file", "tools/plugin-rust-sdks.mjs"], "Rust SDK generation");
    await command(stage, "bun", ["--no-env-file", "-e", verify], "SDK verification");
    const changes = await safeChanges(root, stage);
    const now = sourceFiles(root);
    if (now.length !== sources.size || now.some(name => !sources.get(name)?.equals(read(root, name)))) {
      throw Error("Inputs changed during generation. Retry with the latest contract.");
    }
    apply(root, changes);
    return {changed:changes.map(c => c.name)};
  } finally {
    rmSync(stage, {recursive:true, force:true});
  }
}
