import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { profile } from "./profile";
import type { Settings } from "./config";

export async function qualifyCore(pool: Pool, settings: Settings, productToken: string, accountToken: string) {
  const binary = process.env.AUTH_TEST_CORE;
  assert(binary);
  const coreAdmin = new URL(settings.databaseURL);
  coreAdmin.pathname = "/core";
  const api = new URL(coreAdmin);
  api.username = "test_api";
  api.password = randomBytes(32).toString("hex");
  await pool.query("create database core");
  for (const group of ["api", "worker", "builder", "reporter"]) await pool.query(`create role spitzli_${group} nologin`);
  await pool.query(`create role test_api login password '${api.password}' in role spitzli_api`);
  const fixture = await mkdtemp(join(tmpdir(), "spitzli-auth-core-"));
  const file = join(fixture, "core.json");
  const config = profile(settings);
  const local = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const origin = local.url.origin;
  await local.stop();
  let child;
  try {
    await writeFile(file, JSON.stringify(config.core));
    const env = { PATH: process.env.PATH, ...config.env, CLOUD_HTTP_LISTEN: new URL(origin).host,
      CLOUD_GRPC_DISABLED: "1", CLOUD_DSN: api.href };
    assert.equal(await Bun.spawn([binary, "migrate"], { env: { ...env, CLOUD_ADMIN_DSN: coreAdmin.href } }).exited, 0);
    child = Bun.spawn([binary, "--config", file, "api"], { env, stderr: "inherit" });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null) throw new Error(`Core exited with status ${child.exitCode}`);
      if (await fetch(origin + "/healthz").then(reply => reply.ok, () => false)) break;
      await Bun.sleep(100);
    }
    const call = (path: string, token: string, method = "GET") => fetch(origin + path,
      { method, headers: { authorization: `Bearer ${token}` } });
    const create = "/v1/account/personal-workspace";
    assert.equal((await call(create, productToken, "POST")).status, 401);
    const workspace = await call(create, accountToken, "POST");
    assert.equal(workspace.status, 200);
    const personal = await workspace.json();
    assert.match(personal.project, /^[1-9][0-9]+$/);
    assert.deepEqual(await (await call(create, accountToken, "POST")).json(), personal);
    const path = `/v1/projects/${personal.project}/apps`;
    assert.equal((await call(path, productToken)).status, 200);
    assert.equal((await call(path, accountToken)).status, 401);
    console.info("Core accepted the verified account, created its personal workspace once, and authorized the product token only on the product API.");
  } finally {
    if (child) { child.kill(); await child.exited; }
    await rm(fixture, { recursive: true, force: true });
  }
}
