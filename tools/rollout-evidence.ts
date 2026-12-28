import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { operationId, projectId } from '@spitzli/cloud';
import { grpcTransport } from '@spitzli/cloud/node';
import { watchOperation, websocketProtocol } from '../packages/client/src/gen/catalog';
import { asRecord, image } from '../tests/client';
import { apiAudience, type startIssuer } from '../tests/issuer';
import { socketEvent } from './extension-wire';

type Settings = Record<string, string>;
type Child = { kill(signal?: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void; exited: Promise<number> };
type Context = {
  server: string;
  dir: string;
  base: Settings;
  publicOrigin: string;
  project: string;
  neighbor: string;
  adminDsn: string;
  issuer: ReturnType<typeof startIssuer>;
  run(this: void, command: string[], extra?: Settings, quiet?: boolean): string;
  launch(this: void, command: string[], extra: Settings): Promise<Child>;
  port(this: void): Promise<number>;
  until(this: void, label: string, check: () => boolean | Promise<boolean>): Promise<void>;
  runtimeDatabase(dsn: string): Settings;
  snapshotDatabase(source: string): (target: string) => void;
  log(this: void, message: string): void;
  previousServer?: string;
};

const BunSocket = WebSocket as typeof WebSocket & { new (url: string, options: Bun.WebSocketOptions): WebSocket };

export async function rolloutEvidence(ctx: Context) {
  const { server, dir, base, publicOrigin, project, neighbor, adminDsn, run, launch, port, until, log } = ctx;
  const sql = (statement: string, dsn = adminDsn) =>
    run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', dsn, '-c', statement]);
  const stop = async (child: Child, signal: 'SIGTERM' | 'SIGINT' = 'SIGTERM') => {
    child.kill(signal);
    assert.equal(await child.exited, 0, 'graceful exit');
  };
  const launchApi = async (settings: Settings = {}, binary = server, config?: string) => {
    const hostname = `127.0.0.1:${await port()}`;
    const address = `http://${hostname}`;
    const child = await launch([binary, ...(config ? ['--config', config] : []), 'api'], {
      ...base, CLOUD_HTTP_LISTEN: hostname, CLOUD_GRPC_DISABLED: '1', ...settings,
    });
    await until('rollout API', async () => (await fetch(address + '/healthz')).ok);
    return { child, address };
  };
  const bearer = (user: string) => ({ authorization: `Bearer ${ctx.issuer.token(user, apiAudience)}` });
  const api = (address: string, path: string, user: string, body?: object, key?: string, generation?: number) =>
    fetch(address + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...bearer(user),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(key ? { 'idempotency-key': key } : {}),
        ...(generation ? { 'if-match': `"${generation}"` } : {}) },
      body: body && JSON.stringify(body),
    });
  const accepted = async (response: Response) => {
    assert.equal(response.status, 202, await response.clone().text());
    const location = response.headers.get('location');
    assert(location);
    return { body: asRecord(await response.json()), location };
  };
  const paths = (id: string) => `/v1/projects/${id}/apps`;
  const create = (address: string, id: string, user: string, name: string) =>
    api(address, paths(id), user, { image, name }, name);
  const ticket = (address: string, user: string) => fetch(address + '/v1/socket-ticket', {
    method: 'POST', headers: { ...bearer(user), origin: publicOrigin },
  });
  const issue = async (address: string, user: string) => {
    const reply = await ticket(address, user);
    assert.equal(reply.status, 200);
    const value = asRecord(await reply.json()).ticket;
    assert(typeof value === 'string');
    return value;
  };
  const open = async (address: string, value: string) => {
    const socket = new BunSocket(address.replace(/^http/, 'ws') + '/v1/socket', {
      protocols: [websocketProtocol, `ticket.${value}`], headers: { origin: publicOrigin },
    });
    try { await socketEvent(socket, 'open'); return socket; } catch { socket.close(); return null; }
  };
  const connect = async (address: string, user: string) => {
    const socket = await open(address, await issue(address, user));
    assert(socket);
    return socket;
  };
  async function command(socket: WebSocket, operation: string, input: object) {
    const response = socketEvent(socket, 'message');
    socket.send(JSON.stringify({ id: 'command', operation, input }));
    return asRecord(JSON.parse(String((await response).data)));
  }
  const watch = (socket: WebSocket, id: string, operation: string) =>
    command(socket, watchOperation, { project: { value: id }, operation: { value: operation }, after: 1 });

  const grpcTarget = `127.0.0.1:${await port()}`;
  const [first, second] = await Promise.all([
    launchApi({ CLOUD_GRPC_DISABLED: '0', CLOUD_GRPC_LISTEN: grpcTarget }), launchApi(),
  ]);
  const extraProject = run([server, 'bootstrap', 'developer-c', '8'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
  sql(`INSERT INTO project_roles (project,principal,role)
       SELECT ${project},principal,'viewer' FROM identities WHERE subject IN ('developer-b','developer-c')`);
  sql("INSERT INTO identities (issuer,subject,principal) SELECT issuer,'developer-alias',principal FROM identities WHERE subject='developer-a'");
  const app = await accepted(await create(first.address, project, 'developer-a', 'rollout-first'));
  const appId = (receipt: typeof app) => {
    const id = asRecord(receipt.body.app).value;
    assert(typeof id === 'string' && /^[0-9]+$/.test(id), 'expected a decimal app ID');
    return id;
  };
  const outside = await accepted(await create(second.address, extraProject, 'developer-c', 'rollout-other'));
  const operation = asRecord(app.body.operation).value;
  const outsideOperation = asRecord(outside.body.operation).value;
  assert(typeof operation === 'string' && typeof outsideOperation === 'string');

  // Redeem from the other replica first, then race one ticket on both.
  const crossTicket = await issue(first.address, 'developer-a');
  const crossReplica = await open(second.address, crossTicket);
  assert(crossReplica);
  const shared = await issue(second.address, 'developer-a');
  const winners = (await Promise.all([open(first.address, shared), open(second.address, shared)]))
    .filter((socket): socket is WebSocket => socket !== null);
  assert.equal(winners.length, 1, 'a ticket admits one socket across replicas');
  assert.equal(await open(first.address, shared), null, 'ticket replay');
  const expired = await issue(first.address, 'developer-a');
  const expiredHash = createHash('sha256').update(expired).digest('hex');
  sql(`UPDATE socket_sessions SET expires_at=now()-interval '1 second' WHERE ticket_hash=decode('${expiredHash}','hex')`);
  assert.equal(await open(second.address, expired), null, 'expired cross-replica ticket');

  const pending = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    issue(index % 2 ? first.address : second.address, 'developer-a')));
  assert.equal((await ticket(second.address, 'developer-a')).status, 503, 'shared pending ticket limit');
  assert.equal((await ticket(first.address, 'developer-alias')).status, 503, 'linked identities share the same limit');
  const socketsA = [crossReplica, ...winners];
  for (const [index, value] of pending.slice(0, 6).entries()) {
    const socket = await open(index % 2 ? first.address : second.address, value);
    assert(socket);
    socketsA.push(socket);
  }
  assert.equal(await open(second.address, pending[6]!), null, 'shared connection limit');
  const socketsB = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    connect(index % 2 ? second.address : first.address, 'developer-b')));
  const crossHash = createHash('sha256').update(crossTicket).digest('hex');
  sql(`UPDATE socket_sessions SET follow_project=${project} WHERE ticket_hash=decode('${crossHash}','hex')`);
  await Promise.all(socketsA.slice(0, 7).map(async socket =>
    assert.equal((await watch(socket, project, operation)).type, 'result')));
  const finalA = socketsA[7]!;
  assert.equal(asRecord((await watch(finalA, project, operation)).error).code, 'FAILURE_CODE_BUSY');
  sql(`UPDATE socket_sessions SET follow_project=NULL WHERE ticket_hash=decode('${crossHash}','hex')`);
  await Promise.all([finalA, ...socketsB].map(async socket =>
    assert.equal((await watch(socket, project, operation)).type, 'result')));
  const unrelated = await connect(second.address, 'developer-c');
  const refused = await watch(unrelated, project, operation);
  assert.equal(asRecord(refused.error).code, 'FAILURE_CODE_BUSY');
  assert.equal((await watch(unrelated, extraProject, outsideOperation)).type, 'result');
  const freed = socketsA[0]!;
  assert.equal((await command(freed, 'operations.v1.cancel', {})).type, 'result');
  assert.equal((await command(unrelated, 'operations.v1.cancel', {})).type, 'result');
  assert.equal((await watch(unrelated, project, operation)).type, 'result');
  const restartSocket = socketsB[0]!;
  const restarted = socketEvent(restartSocket, 'close');
  const transport = grpcTransport({
    target: grpcTarget, insecureLoopback: true, accessToken: () => ctx.issuer.token('developer-a', apiAudience),
  });
  let observed = false;
  const grpcStopped = assert.rejects(transport.watch({
    project: projectId(project), operation: operationId(operation),
  }, () => { observed = true; }), /service restart|unavailable/i);
  await until('first gRPC watch event', () => observed);
  const hold = await launch(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
    `BEGIN; SELECT id FROM projects WHERE id=${neighbor} FOR UPDATE; SELECT pg_sleep(3); COMMIT`], {});
  await until('application write fixture lock', () => sql(
    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE 'BEGIN; SELECT id FROM projects%')") === 't');
  const inFlight = create(first.address, neighbor, 'developer-b', 'accepted-during-drain');
  await until('in-flight database request', () => sql(
    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE usename='sandbox_api' AND cardinality(pg_blocking_pids(pid))>0)") === 't');
  const stopping = stop(first.child);
  const drained = await accepted(await inFlight);
  await stopping;
  await grpcStopped;
  assert.equal((await restarted).code, 1012, 'upgraded socket gets a restart close frame');
  assert.equal(await hold.exited, 0);
  assert.equal((await api(second.address, drained.location, 'developer-b')).status, 200);
  for (const socket of [...socketsA, ...socketsB, unrelated]) socket.close();
  await until('socket capacity released', () => sql('SELECT count(*) FROM socket_sessions WHERE connected') === '0');
  log('API drained an accepted write and WebSockets; shared tickets, user and project limits passed');

  const worker = await launch([server, 'worker'], base);
  const operationState = async (path: string, user: string) =>
    asRecord(await (await api(second.address, path, user)).json()).state;
  await until('first app provisioned', async () => await operationState(app.location, 'developer-a') === 'OPERATION_STATE_SUCCEEDED');
  await stop(worker);
  const operatorDsn = new URL(adminDsn);
  operatorDsn.username = 'sandbox_operator';
  operatorDsn.password = randomBytes(24).toString('hex');
  sql(`CREATE ROLE sandbox_operator LOGIN PASSWORD '${operatorDsn.password}';
       GRANT USAGE ON SCHEMA public TO sandbox_operator;
       GRANT SELECT ON cloud_schema TO sandbox_operator;
       GRANT EXECUTE ON FUNCTION reconcile_unknown_operation(bigint,bigint,bigint,text) TO sandbox_operator`);
  const reconcile = (generation: string, quiet?: boolean, dsn = operatorDsn.href) => run(
    [server, 'reconcile-operation', project, operation, generation, 'recheck fixture after lost response'],
    { CLOUD_OPERATOR_DSN: dsn }, quiet);
  sql(`UPDATE operations SET state=5, due=now()+interval '1 hour', lease_until=now()+interval '1 hour'
       WHERE project=${project} AND id=${operation}`);
  assert.throws(() => reconcile('1', true));
  sql(`UPDATE operations SET lease_until=NULL WHERE project=${project} AND id=${operation}`);
  assert.throws(() => reconcile('2', true));
  assert.throws(() => reconcile('1', true, base.CLOUD_DSN));
  const audit = reconcile('1');
  assert.match(audit, /^[0-9]+$/);
  const alreadyDue = reconcile('1');
  assert.match(alreadyDue, /^[0-9]+$/);
  assert.notEqual(alreadyDue, audit);
  assert.equal(sql(`SELECT count(*) FROM reconciliation_audit WHERE id IN (${audit},${alreadyDue}) AND generation=1 AND operator='sandbox_operator'`), '2');
  assert.throws(() => run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', operatorDsn.href,
    '-c', 'DELETE FROM reconciliation_audit'], {}, true));
  const recovery = await launch([server, 'worker'], base);
  await until('read-only provider reconciliation', async () => await operationState(app.location, 'developer-a') === 'OPERATION_STATE_SUCCEEDED');
  await stop(recovery);
  assert.equal(sql(`SELECT count(*) FROM fixture_allocations WHERE id='${appId(app)}'`, base.FIXTURE_DSN), '1');
  await stop(second.child);
  log('audited provider observation rejected leased and stale operations and recovered a single allocation');

  const repo = resolve(dir, 'build-source');
  mkdirSync(repo);
  run(['git', 'init', '-q', '-b', 'main', repo]);
  run(['git', '-C', repo, '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    'commit', '-q', '--allow-empty', '-m', 'Build fixture']);
  const commit = run(['git', '-C', repo, 'rev-parse', 'HEAD']);
  const builder = resolve(dir, 'test-builder.sh');
  writeFileSync(builder, `#!/bin/bash
set -eu
fixture=$(dirname -- "$0")
printf '%s\n' "$2" >> "$fixture/build-started"
while [[ ! -f "$fixture/build-release" ]]; do sleep .05; done
printf '{"commit":"%s","image":"%s@sha256:${'a'.repeat(64)}"}\n' "$2" "$3"
`, { mode: 0o700 });
  const buildConfig = resolve(dir, 'builds.yml');
  writeFileSync(buildConfig, JSON.stringify({
    builds: { builder, projects: { [project]: {
      repository: repo, allowed_ref: 'refs/heads/main',
      publish_repository: 'localhost:5000/rollout', deploy_repository: 'localhost:5000/rollout',
      provider_instance: 'reference-container-v1',
    } } },
  }));
  const buildApi = await launchApi({}, server, buildConfig);
  const another = await accepted(await create(buildApi.address, project, 'developer-a', 'rollout-build-next'));
  const provision = await launch([server, 'worker'], base);
  await until('second build target provisioned', async () => asRecord(
    await (await api(buildApi.address, another.location, 'developer-a')).json()).state === 'OPERATION_STATE_SUCCEEDED');
  await stop(provision);
  const buildRequest = async (target: typeof app, key: string) => accepted(await api(
    buildApi.address, `${paths(project)}/${appId(target)}/builds`,
    'developer-a', { commit }, key, 1));
  const firstBuild = await buildRequest(app, 'drain-current');
  const queuedBuild = await buildRequest(another, 'drain-next');
  const buildState = async (build: typeof firstBuild) => asRecord(
    await (await api(buildApi.address, build.location, 'developer-a')).json());
  const startBuild = () => launch([server, '--config', buildConfig, 'build-worker'], base);
  const building = await startBuild();
  await until('fixture builder started', () => Bun.file(resolve(dir, 'build-started')).exists());
  const stoppedBuild = stop(building);
  await Bun.sleep(200);
  writeFileSync(resolve(dir, 'build-release'), '');
  await stoppedBuild;
  assert.equal((await buildState(firstBuild)).state, 'BUILD_STATE_DEPLOYMENT_QUEUED');
  assert.equal((await buildState(queuedBuild)).state, 'BUILD_STATE_QUEUED');
  const buildRestart = await startBuild();
  await until('unclaimed build recovers', async () => (await buildState(queuedBuild)).state === 'BUILD_STATE_DEPLOYMENT_QUEUED');
  await stop(buildRestart);
  assert.equal((await Bun.file(resolve(dir, 'build-started')).text()).trim().split('\n').length, 2);
  await stop(buildApi.child);
  log('build worker checkpointed the active build on SIGTERM and processed the queued build once after restart');

  if (ctx.previousServer) {
    const previous = ctx.previousServer;
    const db = (name: string) => {
      const url = new URL(adminDsn);
      url.pathname = name;
      return url.href;
    };
    const upgradeDsn = db('cloud_upgrade');
    const restoreDsn = db('cloud_rollback');
    sql('CREATE DATABASE cloud_upgrade', db('postgres'));
    sql('CREATE DATABASE cloud_rollback', db('postgres'));
    const oldProject = run([previous, 'bootstrap', 'rollout-version', '8'], { ...base, CLOUD_ADMIN_DSN: upgradeDsn });
    const beforeVersion = sql('SELECT max(version) FROM cloud_schema', upgradeDsn);
    const before = await launchApi(ctx.runtimeDatabase(upgradeDsn), previous);
    const receipt = await accepted(await create(before.address, oldProject, 'rollout-version', 'version-fixture'));
    await stop(before.child, 'SIGINT');

    const restore = ctx.snapshotDatabase('cloud_upgrade');
    run([server, 'migrate'], { CLOUD_ADMIN_DSN: upgradeDsn });
    const afterVersion = sql('SELECT max(version) FROM cloud_schema', upgradeDsn);
    assert(Number(afterVersion) > Number(beforeVersion), 'previous binary must precede the target version');
    const after = await launchApi(ctx.runtimeDatabase(upgradeDsn));
    const replay = await accepted(await create(after.address, oldProject, 'rollout-version', 'version-fixture'));
    assert.deepEqual(replay, receipt);
    await stop(after.child);
    const incompatible = Bun.spawn([previous, 'api'], {
      env: { ...base, ...ctx.runtimeDatabase(upgradeDsn), CLOUD_GRPC_DISABLED: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const timeout = setTimeout(() => incompatible.kill('SIGKILL'), 8_000);
    try {
      assert.equal(await incompatible.exited, 1);
      assert.match(await new Response(incompatible.stderr).text(), /schema version does not match/);
    } finally { clearTimeout(timeout); }
    restore('cloud_rollback');
    assert.equal(sql('SELECT max(version) FROM cloud_schema', restoreDsn), beforeVersion);
    const rollback = await launchApi(ctx.runtimeDatabase(restoreDsn), previous);
    assert.deepEqual(await accepted(await create(rollback.address, oldProject, 'rollout-version', 'version-fixture')), receipt);
    await stop(rollback.child, 'SIGINT');
    log(`schema ${beforeVersion} → ${afterVersion} preserved the accepted receipt; the previous binary rejected the new schema and replayed the same receipt after restore`);
  }
}
