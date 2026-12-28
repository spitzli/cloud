import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { resolve } from 'node:path';
import { accountAudience, accountClient, allScopes, apiAudience, mcpAudience, startIssuer } from '../tests/issuer';
import { asRecord, image, rpcMeta } from '../tests/client';
import { benchmarkPostgres } from './postgres-bench';
import { extensionEvidence } from './extension-evidence';
import { openExtensionSocket, socketEvent } from './extension-wire';
import { extensionLifecycle } from './extension-lifecycle';
import { privateExtensionEvidence } from './extension-private';
import { privateGitFixture } from './private-git-evidence';
import { rolloutEvidence } from './rollout-evidence';
import { startDemoUi } from './demo-ui';
import { startDomainRoutingEvidence } from './domain-routing-evidence';

const issuer = startIssuer();
const mode = process.argv[2] ?? 'test';
if (!['test', 'organization-onboarding', 'instances', 'instance-worker', 'serve', 'demo-ui', 'demo-console', 'zitadel', 'identity-zitadel', 'baseline', 'docker', 'kubernetes', 'domain-routing', 'dragonfly', 'dragonfly-tls', 'postgres-load', 'postgres-workers', 'postgres-sustained', 'extension', 'extension-private', 'rollout', 'installation-config', 'file-objects', 'plugin', 'rabbitmq', 'rabbitmq-topic', 'rabbitmq-stream', 'database-queue'].includes(mode)) throw new Error('Unknown sandbox mode');
const embeddedHosting = process.env.SPITZLI_TEST_EMBEDDED_KUBERNETES === '1' && mode === 'domain-routing';
const sustainedBenchmark = mode === 'postgres-sustained';
const splitWorkerBenchmark = mode === 'postgres-workers' || sustainedBenchmark;
const sustainedLanes = sustainedBenchmark ? Number(process.argv[3] ?? 1) : undefined;
if (sustainedLanes !== undefined && (!Number.isInteger(sustainedLanes) || sustainedLanes < 1 || sustainedLanes > 8)) {
  throw new Error('postgres-sustained requires 1–8 worker lanes');
}
const suffix = randomBytes(5).toString('hex');
const pg = `spitzli-rebuild-db-${suffix}`;
const proxy = `spitzli-rebuild-proxy-${suffix}`;
const zitadel = `spitzli-rebuild-oidc-${suffix}`;
const dragonfly = `spitzli-rebuild-dragonfly-${suffix}`;
const daemon = `spitzli-rebuild-daemon-${suffix}`;
const registry = `spitzli-rebuild-registry-${suffix}`;
const network = `spitzli-rebuild-network-${suffix}`;
const password = randomBytes(24).toString('hex');
mkdirSync('.sandbox', { recursive: true, mode: 0o700 });
const dir = mkdtempSync(resolve('.sandbox/run-'));
const log = (message: string) => console.log(`sandbox: ${message}`);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('CLOUD_') || key.startsWith('FIXTURE_') || key.startsWith('PROVIDER_')) delete env[key];
}

function run(cmd: string[], extra: Record<string, string> = {}, quiet = false) {
  const result = Bun.spawnSync(cmd, { env: { ...env, ...extra }, stderr: quiet ? 'ignore' : 'inherit' });
  if (result.exitCode !== 0) throw new Error(`Command failed: ${cmd.slice(0, 2).join(' ')} (${result.exitCode})`);
  return result.stdout.toString().trim();
}

// Keep both tools and the archive in the disposable PostgreSQL container.
// The runner's pg_dump may be older than the server.
function snapshotDatabase(source: string) {
  const exec = ['docker', 'exec', '--user', 'postgres', pg];
  const dump = `/tmp/${source}.pgdump`;
  run([...exec, 'pg_dump', '--format=custom', '--file', dump, source]);
  return (target: string) => {
    run([...exec, 'pg_restore', '--exit-on-error', '--dbname', target, dump]);
  };
}

function port(): Promise<number> {
  const server = createServer();
  return new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const bound = server.address();
      server.close(() => typeof bound === 'object' && bound ? accept(bound.port) : reject(new Error('No socket')));
    });
  });
}

async function until(label: string, check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 160; attempt++) {
    try { if (await check()) return; } catch { /* Wait for the listener. */ }
    await Bun.sleep(125);
  }
  throw new Error(`Timeout waiting for ${label}`);
}

let dbStarted = false;
let proxyStarted = false;
let zitadelStarted = false;
let networkCreated = false;
let daemonStarted = false;
let dragonflyStarted = false;
let registryStarted = false;
let shuttingDown = false;
const services = new Set<ReturnType<typeof Bun.spawn>>();
let stopDemo: (() => Promise<void>) | undefined;
async function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopDemo?.();
  for (const service of services) service.kill('SIGTERM');
  await Promise.all([...services].map(service => service.exited));
  await issuer.stop();
  if (zitadelStarted) {
    if (mode === 'identity-zitadel') run(['docker', 'rm', '-f', '-v', zitadel], {}, true);
    else run(['docker', 'stop', '-t', '3', zitadel], {}, true);
  }
  if (proxyStarted) run(['docker', 'stop', '-t', '1', proxy], {}, true);
  if (dbStarted) run(['docker', 'stop', '-t', '1', pg], {}, true);
  if (daemonStarted) run(['docker', 'rm', '-f', '-v', daemon], {}, true);
  if (dragonflyStarted) run(['docker', 'rm', '-f', '-v', dragonfly], {}, true);
  if (registryStarted) run(['docker', 'stop', '-t', '2', registry], {}, true);
  if (networkCreated) run(['docker', 'network', 'rm', network], {}, true);
  rmSync(dir, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().then(() => process.exit()); });
}

try {
  run(['docker', 'run', '--detach', '--rm', '--name', pg, '-e', 'POSTGRES_PASSWORD',
    '-p', '127.0.0.1::5432', 'postgres:18.6', ...(mode === 'postgres-load' || splitWorkerBenchmark ? [
      '-c', 'log_lock_waits=on', '-c', 'deadlock_timeout=5ms', '-c', 'log_line_prefix=%m [%p] %a ',
    ] : [])], { POSTGRES_PASSWORD: password });
  dbStarted = true;
  const portLine = run(['docker', 'port', pg, '5432/tcp']);
  const dbAuthority = `postgresql://postgres:${password}@${portLine}`;
  await until('PostgreSQL', () => Bun.spawnSync(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'SELECT 1'],
    { stderr: 'ignore' }).exitCode === 0);
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE cloud', '-c', 'CREATE DATABASE fixture']);
  const apiPassword = randomBytes(24).toString('hex');
  const workerPassword = randomBytes(24).toString('hex');
  const builderPassword = randomBytes(24).toString('hex');
  const reporterPassword = randomBytes(24).toString('hex');
  const revealPassword = randomBytes(24).toString('hex');
  const operatorRevealPassword = randomBytes(24).toString('hex');
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', `
    CREATE ROLE spitzli_api NOLOGIN;
    CREATE ROLE spitzli_worker NOLOGIN;
    CREATE ROLE spitzli_builder NOLOGIN;
    CREATE ROLE spitzli_reporter NOLOGIN;
    CREATE ROLE sandbox_api LOGIN PASSWORD '${apiPassword}' IN ROLE spitzli_api;
    CREATE ROLE sandbox_worker LOGIN PASSWORD '${workerPassword}' IN ROLE spitzli_worker;
    CREATE ROLE sandbox_builder LOGIN PASSWORD '${builderPassword}' IN ROLE spitzli_builder;
    CREATE ROLE sandbox_reporter LOGIN PASSWORD '${reporterPassword}' IN ROLE spitzli_reporter;
    CREATE ROLE spitzli_reveal NOLOGIN;
    CREATE ROLE sandbox_reveal LOGIN PASSWORD '${revealPassword}' IN ROLE spitzli_reveal;
    CREATE ROLE spitzli_operator_reveal NOLOGIN;
    CREATE ROLE sandbox_operator_reveal LOGIN PASSWORD '${operatorRevealPassword}' IN ROLE spitzli_operator_reveal;
  `]);
  const adminDsn = `${dbAuthority}/cloud`;
  function runtimeDatabase(dsn: string) {
    const api = new URL(dsn);
    const worker = new URL(dsn);
    api.username = 'sandbox_api';
    api.password = apiPassword;
    worker.username = 'sandbox_worker';
    worker.password = workerPassword;
    const builder = new URL(dsn);
    builder.username = 'sandbox_builder';
    builder.password = builderPassword;
    const reporter = new URL(dsn);
    reporter.username = 'sandbox_reporter';
    reporter.password = reporterPassword;
    return { CLOUD_DSN: api.href, CLOUD_WORKER_DSN: worker.href, CLOUD_BUILDER_DSN: builder.href, CLOUD_REPORTER_DSN: reporter.href };
  }
  // Secret reveals use their own login (instances modes only).
  const revealDatabase = new URL(adminDsn);
  revealDatabase.username = 'sandbox_reveal';
  revealDatabase.password = revealPassword;
  const revealDsn = revealDatabase.href;
  const operatorRevealDatabase = new URL(adminDsn);
  operatorRevealDatabase.username = 'sandbox_operator_reveal';
  operatorRevealDatabase.password = operatorRevealPassword;
  const operatorRevealDsn = operatorRevealDatabase.href;
  const [http, grpc, tls, grpcTls, remote] = await Promise.all(Array.from({ length: 5 }, port));
  if (!http || !grpc || !tls || !grpcTls || !remote) throw new Error('Failed to allocate local ports');
  const publicOrigin = `https://127.0.0.1:${tls}`;
  const base = {
    ...runtimeDatabase(adminDsn),
    CLOUD_ISSUER: issuer.origin,
    CLOUD_API_AUDIENCE: apiAudience,
    CLOUD_MCP_AUDIENCE: mcpAudience,
    CLOUD_HTTP_LISTEN: `127.0.0.1:${http}`,
    CLOUD_GRPC_LISTEN: `127.0.0.1:${grpc}`,
    CLOUD_PUBLIC_ORIGIN: publicOrigin,
  };
  const cert = resolve(dir, 'cert.pem');
  const key = resolve(dir, 'key.pem');
  const extensionMode = mode === 'extension' || mode === 'extension-private';
  const separateTrust = extensionMode || mode === 'zitadel' || mode === 'test';
  const trust = separateTrust ? resolve(dir, 'ca.pem') : cert;
  if (separateTrust) {
    const caKey = resolve(dir, 'ca-key.pem');
    const csr = resolve(dir, 'server.csr');
    const extensions = resolve(dir, 'server.ext');
    writeFileSync(extensions, 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
    run(['openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=Spitzli extension sandbox CA', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', caKey, '-out', trust], {}, true);
    run(['openssl', 'req', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=localhost',
      '-keyout', key, '-out', csr], {}, true);
    run(['openssl', 'x509', '-req', '-in', csr, '-CA', trust, '-CAkey', caKey, '-set_serial', '1',
      '-days', '1', '-extfile', extensions, '-out', cert], {}, true);
  } else {
    run(['openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout', key, '-out', cert], {}, true);
  }
  writeFileSync(resolve(dir, 'nginx.conf'), `
    pid /tmp/nginx.pid;
    error_log stderr warn;
    events {}
    http {
      access_log off;
      ssl_certificate /sandbox/cert.pem;
      ssl_certificate_key /sandbox/key.pem;
      map $http_upgrade $connection_upgrade { default upgrade; '' close; }
      server {
        listen 127.0.0.1:${tls} ssl;
        location / {
          proxy_pass http://127.0.0.1:${http};
          proxy_http_version 1.1;
          proxy_set_header Host $http_host;
          proxy_set_header Upgrade $http_upgrade;
          proxy_set_header Connection $connection_upgrade;
          proxy_buffering off;
        }
      }
      server {
        listen 127.0.0.1:${grpcTls} ssl;
        http2 on;
        location / { grpc_pass grpc://127.0.0.1:${grpc}; }
      }
    }`);
  run(['docker', 'run', '--detach', '--rm', '--name', proxy, '--network', 'host',
    '--mount', `type=bind,source=${dir},target=/sandbox,readonly`, 'nginx:1.28-alpine',
    'nginx', '-g', 'daemon off;', '-c', '/sandbox/nginx.conf']);
  proxyStarted = true;

  const server = resolve((embeddedHosting && process.env.SPITZLI_TEST_DISTRIBUTION_SERVER)
    || (mode === 'baseline' ? 'target/minimal/debug/server'
    : splitWorkerBenchmark ? 'target/release/server' : 'target/debug/server'));
  run([server, 'migrate'], { CLOUD_ADMIN_DSN: adminDsn });
  if (mode === 'baseline') {
    const before = performance.now();
    const child = Bun.spawn([server], { env: { ...env, CLOUD_DSN: base.CLOUD_DSN,
      CLOUD_HTTP_LISTEN: base.CLOUD_HTTP_LISTEN }, stdout: 'inherit', stderr: 'inherit' });
    services.add(child);
    const url = `http://${base.CLOUD_HTTP_LISTEN}/healthz`;
    await until('minimal Core', async () => (await fetch(url)).ok);
    const startupMs = performance.now() - before;
    await Bun.sleep(200);
    const idleStatus = await Bun.file(`/proc/${child.pid}/status`).text();
    const samples = [];
    for (let sample = 0; sample < 100; sample++) {
      const start = performance.now();
      const response = await fetch(url);
      if (await response.text() !== 'ok') throw new Error('Minimal health check failed');
      samples.push(performance.now() - start);
    }
    const ordered = samples.sort((a, b) => a - b);
    log(JSON.stringify({
      profile: 'minimal debug', platform: process.platform, architecture: process.arch,
      binaryBytes: statSync(server).size, idleRssKiB: Number(/VmRSS:\s+(\d+)/.exec(idleStatus)?.[1]),
      startupMs, samples: samples.length, errors: 0,
      healthMs: { p50: ordered[49], p95: ordered[94], p99: ordered[98] },
    }));
  } else if (mode === 'zitadel' || mode === 'demo-console' || mode === 'identity-zitadel') {
    await zitadelEvidence(issuer);
  } else {
    const clean = mode === 'organization-onboarding' || mode === 'instances' || mode === 'instance-worker';
    if (clean) run([server, 'migrate'], { CLOUD_ADMIN_DSN: adminDsn });
    const project = clean ? '1' : run([server, 'bootstrap', 'developer-a', '64'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
    const neighbor = clean ? '2' : run([server, 'bootstrap', 'developer-b', '8'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
    const fixture = { FIXTURE_DSN: `${dbAuthority}/fixture` };
    const token = randomBytes(32).toString('hex');
    const test = {
      ...base, ...fixture, TEST_ORIGIN: publicOrigin, TEST_PROJECT: project, TEST_NEIGHBOR: neighbor,
      TEST_GRPC: `127.0.0.1:${grpc}`, TEST_GRPC_TLS: `localhost:${grpcTls}`, TEST_CA: mode === 'test' ? trust : cert,
      TEST_TOKEN: issuer.token('developer-a', apiAudience), TEST_OTHER_TOKEN: issuer.token('developer-b', apiAudience),
      TEST_MCP_TOKEN: issuer.token('developer-a', mcpAudience, allScopes),
      TEST_LIMITED_TOKEN: issuer.token('developer-a', mcpAudience, 'apps.read'),
      TEST_EXPIRED_TOKEN: issuer.token('developer-a', apiAudience, undefined, -30),
      TEST_OTHER_MCP_TOKEN: issuer.token('developer-b', mcpAudience, 'apps.read'),
    };
    const launch = async (command: string[], extra: Record<string, string>, testRun = false) => {
      const child = Bun.spawn(command, { env: { ...env, ...extra }, stdout: 'inherit', stderr: 'inherit' });
      services.add(child);
      if (testRun) {
        const status = await child.exited;
        services.delete(child);
        if (status !== 0) throw new Error(`Test process exited with status ${status}`);
      }
      return child;
    };
    const ready = async () => until('Cloud API', async () => (await fetch(`${publicOrigin}/healthz`, {
      tls: { ca: await Bun.file(trust).text() },
    })).ok);
    if (mode === 'organization-onboarding') {
      const onboarding = resolve(dir, 'organization-onboarding.yml');
      const secret = randomBytes(32).toString('hex');
      const credential = resolve(dir, 'organization-onboarding.secret');
      writeFileSync(credential, secret, { mode: 0o600 });
      const portalAudience = 'sandbox-onboarding-audience';
      const portalClient = 'sandbox-onboarding-client';
      const bundle = 'services: {app: {image: example.invalid/app:1}}';
      const runnerToken = randomBytes(32).toString('hex');
      const attempts: string[] = [];
      const runner = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        async fetch(request) {
          const body = asRecord(await request.json());
          const tenant = asRecord(body.tenant);
          const key = request.headers.get('idempotency-key');
          if (request.method !== 'PUT' || request.headers.get('authorization') !== 'Bearer ' + runnerToken
            || new URL(request.url).pathname !== '/v1/installations/' + String(tenant.organization)
            || request.headers.get('x-request-id') !== tenant.request_id
            || key !== String(tenant.organization) + '-' + String(body.pin)
            || asRecord(body.plan).engine !== 'compose' || body.artifact !== Buffer.from(bundle).toString('base64')) {
            return new Response(null, { status: 403 });
          }
          attempts.push(key);
          return new Response(null, { headers: { 'x-spitzli-ready': attempts.length === 1 ? 'wrong' : key } });
        },
      });
      runner.unref();
      writeFileSync(resolve(dir, 'compose.yml'), bundle);
      writeFileSync(resolve(dir, 'runner.secret'), runnerToken, { mode: 0o600 });
      const plugin = resolve(dir, 'tenant-plugin.yml');
      const declaration = 'name: tenant\nversion: 1.0.0\nkind: hosting\n';
      writeFileSync(onboarding, JSON.stringify({
        saas_runners: { eu: { endpoint: runner.url.origin, token_file: 'runner.secret' } },
        saas: {
          engine: 'compose', artifact: 'compose.yml', sha256: createHash('sha256').update(bundle).digest('hex'),
          endpoint: runner.url.origin, token_file: 'runner.secret', plugins: { tenant: 'tenant-plugin.yml' },
        },
        organization_only: true,
        organization_onboarding_identity: {
          audience: portalAudience, client_id: portalClient, userinfo_url: `${issuer.origin}/userinfo`,
        },
        organization_onboarding_token_file: credential,
        accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo` },
      }));
      for (const flag of ['', 'saas: false']) {
        writeFileSync(plugin, declaration + flag);
        assert.notEqual(Bun.spawnSync([server, '--config', onboarding, 'check-config'], { env, stderr: 'ignore' }).exitCode, 0);
      }
      writeFileSync(plugin, declaration + 'saas: true');
      run([server, '--config', onboarding, 'check-config'], base);
      await launch([server, '--config', onboarding, 'api'], { ...base, CLOUD_GRPC_DISABLED: '1' });
      await ready();
      const ca = await Bun.file(trust).text();
      const operatorAddress = '127.0.0.1:' + String(await port());
      const api = 'http://' + operatorAddress + '/v1/operator/saas';
      const configDsn = new URL(adminDsn);
      configDsn.username = 'sandbox_config';
      configDsn.password = randomBytes(24).toString('hex');
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
        CREATE ROLE sandbox_config LOGIN PASSWORD '${configDsn.password}';
        GRANT USAGE ON SCHEMA public TO sandbox_config;
        GRANT SELECT ON cloud_schema,installation_config TO sandbox_config;
        GRANT EXECUTE ON FUNCTION read_operator_iam(),read_plugin_control(),plugin_control_receipt(text,text),apply_plugin_control(bigint,text,text,text,text,text,jsonb),read_billing_policy(),change_billing_policy(bigint,jsonb,text),persist_billing_decision(bigint,bigint,text,jsonb),read_saas_control(),change_saas_control(bigint,text,text,jsonb,bytea,text),
          save_installation_config(bigint,jsonb,jsonb,text,text,text[]),bound_file_destinations() TO sandbox_config;`]);
      const opToken = randomBytes(32).toString('hex');
      const opFile = resolve(dir, 'saas-admin.secret');
      writeFileSync(opFile, opToken, { mode: 0o600 });
      const opEnv = { CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_TOKEN_FILE: opFile, CLOUD_CONFIG_LISTEN: operatorAddress };
      run([server, '--config', onboarding, 'config-import'], opEnv);
      await launch([server, '--config', onboarding, 'config-serve'], opEnv);
      const admin = (body?: object, revision?: number) => fetch(api, {
        method: body ? 'PUT' : 'GET', headers: {
          authorization: 'Bearer ' + opToken, 'content-type': 'application/json',
          ...(revision === undefined ? {} : { 'if-match': JSON.stringify(String(revision)) }),
        }, body: body ? JSON.stringify(body) : undefined,
      });
      await until('SaaS operator API', async () => (await admin()).ok);
      assert.equal((await fetch(api)).status, 401);
      const initial = await admin();
      assert.equal(initial.headers.get('etag'), '"1"');
      const initialPlan = asRecord(await initial.json());
      const stage = { action: 'stage', engine: 'compose', runner: 'eu', plugins: [],
        sha256: createHash('sha256').update(bundle).digest('hex'), artifact: Buffer.from(bundle).toString('base64') };
      assert.equal((await admin(stage)).status, 428);
      assert.equal((await admin({ action: 'activate', pin: 'unknown' }, 1)).status, 400);
      assert.equal((await admin({ ...stage, plugins: ['tenant', 'tenant'] }, 1)).status, 400);
      for (const bad of [{ runner: 'bad' }, { plugins: ['unknown'] }, { token_file: '/tmp/test' }, { sha256: '0'.repeat(64) }]) {
        assert.equal((await admin({ ...stage, ...bad }, 1)).status, 400);
      }
      const staged = await admin({ ...stage, artifact: undefined }, 1);
      const draft = asRecord(await staged.json());
      assert.equal(draft.active, initialPlan.active);
      assert.equal(typeof draft.pin, 'string');
      assert.notEqual(draft.pin, draft.active);
      const activate = { action: 'activate', pin: draft.pin };
      const writes = await Promise.all([admin(activate, 2), admin(activate, 2)]);
      assert.deepEqual(writes.map(r => r.status).sort(), [200, 412]);
      run([server, '--config', onboarding, 'config-import'], opEnv);
      const current = asRecord(await (await admin()).json());
      assert.equal(current.active, draft.pin);
      assert(!JSON.stringify(current).includes(stage.artifact) && !JSON.stringify(current).includes(runnerToken));
      const owner = issuer.accountToken('portal-owner', true, {}, 'owner@example.invalid');
      const other = issuer.accountToken('portal-other', true, {}, 'other@example.invalid');
      const tokenFor = (subject: string, verified = true) => issuer.userInfoToken(subject, portalAudience,
        { azp: portalClient, client_id: portalClient }, { email_verified: verified, email: `${subject}@example.invalid` });
      const portalOwner = tokenFor('portal-owner');
      const portalOther = tokenFor('portal-other');
      const endpoint = '/internal/v1/organization-onboarding';
      const input = {
        operationKey: 'sandbox-organization-001',
        name: 'Sandbox organization',
        slug: 'sandbox-organization',
        workspace: 'Primary workspace',
        project: 'Primary project',
      };
      const send = (path: string, token: string, payload: unknown, key?: string) =>
        fetch(publicOrigin + path, { method: 'POST', tls: { ca }, headers: {
          'authorization': `Bearer ${token}`,
          'content-type': 'application/json',
          ...(key ? { 'x-spitzli-onboarding-token': key } : {}),
        }, body: JSON.stringify(payload) });
      const statuses = [
        [endpoint, owner, input, undefined, 404],
        [endpoint, test.TEST_TOKEN, input, secret, 401],
        [endpoint, owner, input, secret, 401],
        [endpoint, tokenFor('portal-unverified', false), input, secret, 403],
        [endpoint, owner, { ...input, subject: 'portal-other' }, secret, 422],
      ] as const;
      for (const [path, token, body, key, status] of statuses) {
        const response = await send(path, token, body, key);
        if (response.status !== status) throw new Error(`Unexpected onboarding rejection ${response.status} (expected ${status})`);
      }
      const responses = await Promise.all(Array.from({ length: 6 }, () => send(endpoint, portalOwner, input, secret)));
      const receipts = await Promise.all(responses.map(async response => {
        if (!response.ok) throw new Error(`Onboarding failed with ${response.status}`);
        return asRecord(await response.json());
      }));
      const receipt = receipts[0];
      if (!receipt || !['organization', 'workspace', 'project'].every(key => typeof receipt[key] === 'string')
          || receipts.some(value => JSON.stringify(receipt) !== JSON.stringify(value))) {
        throw new Error('Onboarding did not converge on one receipt');
      }
      if ((await send(endpoint, portalOwner, { ...input, project: 'Changed' }, secret)).status !== 409) {
        throw new Error('Changed onboarding unexpectedly reused a receipt');
      }
      if ((await send(endpoint, portalOther, input, secret)).status !== 409) {
        throw new Error('Cross-account slug reuse unexpectedly succeeded');
      }
      if ((await send(endpoint, portalOther, { ...input, slug: 'other-organization' }, secret)).status !== 200) {
        throw new Error('Separate organization onboarding failed');
      }
      const org = String(receipt.organization);
      const ws = String(receipt.workspace);
      const project = String(receipt.project);
      const workspace = `/v1/account/workspaces/${ws}`;
      const otherRead = await fetch(publicOrigin + workspace, { tls: { ca }, headers: { authorization: `Bearer ${other}` } });
      if (otherRead.status !== 404) throw new Error('Workspace crossed customer boundary');
      const wrongAudience = await fetch(publicOrigin + workspace, { tls: { ca }, headers: { authorization: `Bearer ${portalOwner}` } });
      if (wrongAudience.status !== 401) throw new Error('Portal token crossed account API audience');

      for (const path of ['/v1/account/personal-workspace', '/v1/account/register', '/v1/account/workspaces', workspace + '/transfers']) {
        const response = await send(path, owner, path.endsWith('transfers')
          ? { destinationKind: 'account', destinationId: '1' } : { name: 'Personal' });
        if (response.status !== (path === '/v1/account/workspaces' ? 405 : 404)) throw new Error(`Org-only permitted or unexpectedly rejected ${path}: ${response.status}`);
      }
      const count = run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
        'SELECT count(*) FROM organization_onboardings']);
      if (count !== '2') throw new Error('Unexpected durable onboarding count');
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
        DO $policy$
        BEGIN
          ASSERT NOT public.verify_workspace_ownership_policy(false);
          BEGIN
            UPDATE public.workspace_ownership SET organization=NULL,
              account=(SELECT principal FROM public.organization_onboardings WHERE workspace=${ws})
              WHERE workspace=${ws};
            RAISE EXCEPTION 'organization-only accepted a direct personal ownership write';
          EXCEPTION WHEN check_violation THEN
            NULL;
          END;
        END
        $policy$;
      `]);

      const readWorkspace = (id: string, token: string) =>
        fetch(`${publicOrigin}/v1/account/workspaces/${id}`, { tls: { ca }, headers: { authorization: `Bearer ${token}` } });
      const sql = (query: string) => run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', query]);
      const otherWorkspace = sql(`SELECT workspace FROM organization_onboardings WHERE organization<>${org}`);
      if ((await readWorkspace(ws, owner)).status !== 200) throw new Error('Owner could not read the onboarded workspace');
      if ((await readWorkspace(otherWorkspace, other)).status !== 200) throw new Error('Other owner could not read its workspace');
      const workerConfig = resolve(dir, 'saas-worker.yml');
      const workerSettings = asRecord(JSON.parse(readFileSync(onboarding, 'utf8')));
      delete workerSettings.saas;
      writeFileSync(workerConfig, JSON.stringify(workerSettings));
      const reconcile = () => launch([server, '--config', workerConfig, 'saas-worker', '--once'], base, true);
      assert.equal(sql('SELECT count(*) FROM saas_installations'), '2');
      assert.equal(sql('SELECT DISTINCT plan FROM saas_installations'), draft.pin);
      assert.equal((await admin({ action: 'disable' }, 3)).status, 200);
      const third = await send(endpoint, tokenFor('portal-third'), { ...input, slug: 'third-organization' }, secret);
      assert.equal(third.status, 200);
      assert.equal(asRecord(await third.json()).provisioning, undefined);
      assert.equal(sql('SELECT count(*) FROM saas_installations'), '2');
      assert.equal((await admin({ action: 'activate', pin: initialPlan.active }, 4)).status, 200);
      assert.equal(sql('SELECT count(*) FROM saas_plan_audit'), '5');
      const uploaded = Buffer.from('services: {tenant: {image: example.invalid/v2}}');
      const upload = await admin({ ...stage, artifact: uploaded.toString('base64'),
        sha256: createHash('sha256').update(uploaded).digest('hex') }, 5);
      assert.equal(upload.status, 200);
      assert.equal(asRecord(await upload.json()).active, initialPlan.active);
      log('SaaS operator plan import, staging, rollback, access and revision checks passed');
      sql(`UPDATE saas_installations SET due_at=now()+interval '1 hour' WHERE organization<>${org}`);
      await reconcile();
      assert.equal(sql(`SELECT state FROM saas_installations WHERE organization=${org}`), 'queued');
      sql(`UPDATE saas_installations SET due_at=now() WHERE organization=${org}`);
      await Promise.all([reconcile(), reconcile()]);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
      assert.equal(sql(`SELECT state FROM saas_installations WHERE organization=${org}`), 'ready');
      assert.equal(sql(`SELECT count(*) FROM saas_audit WHERE organization=${org}`), '5');
      assert.equal(receipt.provisioning, 'queued');
      assert.equal(asRecord(await (await send(endpoint, portalOwner, input, secret)).json()).provisioning, 'ready');
      assert.equal(sql("SELECT has_function_privilege('spitzli_api','claim_saas(text)','EXECUTE')"), 'f');
      assert.equal(sql(`SELECT finish_saas(${org},1,'queued')`), 'f');
      await runner.stop(true);
      log('SaaS opt-in, atomic enqueue, provider receipt, concurrent retry and audit passed');
      const rid = (n: number) => n.toString(16).padStart(32, '0');
      const directory = 'https://directory.example.invalid';
      const archive = (id: string | number, n: number, expected = 'NULL', instance = 'zitadel') => sql(`
        SELECT status||':'||coalesce(external_id,'-') FROM operator_archive_onboarded_organization(
          ${id},'${rid(n)}','https://staff.example.invalid','staff-subject','${instance}','${directory}',${expected})`);
      // Grants of every kind on the onboarded organization, its workspace and project.
      const [groupMember, direct, legacy, group, service, team] = ['8100000000000001', '8100000000000002',
        '8100000000000003', '8100000000000004', '8100000000000005', '8100000000000006'] as const;
      const digest = (value: string) => `sha256('${value}'::bytea)`;
      const audience = `urn:spitzli:workload:${'a'.repeat(48)}`;
      sql(`
        INSERT INTO principals(id,kind) VALUES (${groupMember},'user'),(${direct},'user'),(${legacy},'user'),(${group},'group'),(${service},'service');
        INSERT INTO organization_memberships(organization,principal,role) VALUES (${org},${groupMember},'member');
        INSERT INTO iam_groups(id,organization,name) VALUES (${group},${org},'Archive group');
        INSERT INTO iam_group_members VALUES (${group},${groupMember});
        INSERT INTO iam_policies(scope,resource,effect,revision) VALUES
          ('workspaces',${ws},'allow',1),('projects',${project},'allow',1),('organizations',${org},'deny',1);
        INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role) VALUES
          ('workspaces',${ws},'allow',1,${group},'viewer'),('projects',${project},'allow',1,${direct},'project.reader');
        INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,permission) VALUES
          ('organizations',${org},'deny',1,${direct},'apps.delete');
        INSERT INTO teams(id,organization) VALUES (${team},${ws});
        INSERT INTO members(team,principal) VALUES (${team},${legacy});
        INSERT INTO project_roles(project,principal,team,role) VALUES (${project},${legacy},NULL,'deployer'),(${project},NULL,${team},'viewer');
        INSERT INTO workload_service_accounts(workspace,id,name) VALUES (${ws},${service},'archive-sa');
        INSERT INTO workload_identity_providers(workspace,id,name,audience) VALUES (${ws},1,'github','${audience}');
        INSERT INTO workload_identity_bindings(workspace,id,service_account,provider,repository_owner_id,repository_id,subject)
          VALUES (${ws},1,${service},1,'1','2','repo:owner/repo:ref:refs/heads/main');
        INSERT INTO workload_identity_grants(workspace,binding,project) VALUES (${ws},1,${project});
        INSERT INTO workload_identity_tokens(token_hash,assertion_hash,assertion_id_hash,workspace,binding,expires_at,assertion_expires_at)
          VALUES (${digest('t')},${digest('a')},${digest('i')},${ws},1,now()+interval '1 minute',now()+interval '2 minutes');`);
      // resolved denial : actor binding blocked : project visible to spitzli_api : group subjects : org deny kept
      const probe = (principal: string) => sql(`
        SELECT set_config('cloud.project','${project}',false), set_config('cloud.principal','${principal}',false);
        SELECT concat_ws(':',
          (SELECT count(*) FROM iam_resolve_project_action(${project},${principal},'apps.read') WHERE denial='apps.read'),
          coalesce((SELECT role FROM iam_resolve_project_action(${project},${principal},'apps.read') WHERE role IS NOT NULL LIMIT 1),'-'),
          coalesce(workspace_project_membership(${project},${principal}),false),
          (SELECT count(*) FROM iam_policy_subjects(${principal})),
          (SELECT count(*) FROM iam_effective_project(${project},${principal}) WHERE denial='apps.delete'));
        SET ROLE spitzli_api;
        SELECT count(*) FROM projects WHERE id=${project};`).split('\n').slice(1);
      const workloadApps = () => sql(`SELECT count(*) FROM authorize_workload_app_list(${digest('t')},${project})`);
      const before = [probe(groupMember).join(' '), probe(direct).join(' '), workloadApps()].join(',');
      if (before !== '0:viewer:f:2:0 1,0:project.reader:f:1:1 1,1') {
        throw new Error(`Archive fixture grants are not effective: ${before}`);
      }

      sql(`INSERT INTO cloud_organizations(id,slug,name) VALUES (9000000000000001,'plain-organization','Plain')`);
      if (archive('9000000000000001', 1) !== 'missing:-' || archive(1, 2) !== 'missing:-'
          || sql('SELECT archived_at IS NULL FROM cloud_organizations WHERE id=9000000000000001') !== 't') {
        throw new Error('Archive accepted an organization without an onboarding receipt');
      }
      sql(`INSERT INTO identity_organization_links (organization,provider_instance,issuer,revision,provisioning_key,state,operation,request_id)
        VALUES (${org},'zitadel','${directory}',1,'${rid(3)}','pending','provision','${rid(3)}')`);
      if (archive(org, 4) !== 'busy:-' || sql(`SELECT archived_at IS NULL FROM cloud_organizations WHERE id=${org}`) !== 't') {
        throw new Error('Archive ignored an unfinished identity organization operation');
      }
      sql(`UPDATE identity_organization_links SET state='linked',operation=NULL,external_id='external-sandbox',
        external_name='Sandbox',revision=2 WHERE organization=${org}`);
      if (archive(org, 7, `'external-sandbox'`, 'other-connector') !== 'conflict:-' || archive(org, 8) !== 'mismatch:-'
          || archive(org, 9, `'external-other'`) !== 'mismatch:-') {
        throw new Error('Archive accepted a foreign or mismatched identity organization');
      }
      if (archive(org, 5, `'external-sandbox'`) !== 'archived:external-sandbox'
          || archive(org, 6, `'external-sandbox'`) !== 'archived:external-sandbox' || archive(org, 10) !== 'mismatch:-') {
        throw new Error('Archive was not idempotent');
      }
      const evidence = sql(`SELECT concat_ws(',',
        (SELECT archived_at IS NOT NULL FROM cloud_organizations WHERE id=${org}),
        (SELECT state||':'||coalesce(external_id,'-') FROM identity_organization_links WHERE organization=${org}),
        (SELECT count(*) FROM identity_organization_link_audit WHERE organization=${org} AND operation='detach'
          AND staff_subject='staff-subject' AND request_id='${rid(5)}'),
        (SELECT string_agg(concat_ws(':',request_id,staff_subject,external_organization,revoked_memberships>0,
           closed_invitations,removed_bindings>0,revoked_credentials>0),';') FROM operator_organization_audit WHERE organization=${org}),
        (SELECT count(*) FROM workspace_memberships WHERE workspace=${ws} AND revoked_at IS NULL),
        (SELECT count(*) FROM organization_memberships WHERE organization=${org}),
        (SELECT count(*) FROM iam_bindings WHERE effect='allow' AND resource IN (${org},${ws},${project})),
        (SELECT count(*) FROM iam_bindings WHERE effect='deny' AND resource=${org}),
        (SELECT count(*) FROM project_roles WHERE project=${project}) + (SELECT count(*) FROM members WHERE team=${team}),
        (SELECT count(*) FROM workload_identity_tokens WHERE workspace=${ws}),
        (SELECT count(*) FROM workload_service_accounts WHERE workspace=${ws} AND disabled_at IS NULL),
        (SELECT count(*) FROM cloud_organizations WHERE archived_at IS NOT NULL))`);
      if (evidence !== `t,detached:-,1,${rid(5)}:staff-subject:external-sandbox:t:0:t:t,0,0,0,1,0,0,0,1`) {
        throw new Error(`Unexpected archive evidence ${evidence}`);
      }
      // Re-add every grant kind behind the archive's back: the archived parent still denies.
      sql(`INSERT INTO organization_memberships(organization,principal,role) VALUES (${org},${groupMember},'member');
        INSERT INTO iam_group_members VALUES (${group},${groupMember});
        INSERT INTO iam_bindings(scope,resource,effect,ordinal,principal,role) VALUES
          ('workspaces',${ws},'allow',2,${group},'viewer'),('projects',${project},'allow',2,${direct},'project.reader');
        INSERT INTO members(team,principal) VALUES (${team},${legacy});
        INSERT INTO project_roles(project,principal,team,role) VALUES (${project},${legacy},NULL,'deployer');
        UPDATE workload_identity_grants SET disabled_at=NULL; UPDATE workload_identity_bindings SET disabled_at=NULL;
        UPDATE workload_identity_providers SET disabled_at=NULL; UPDATE workload_service_accounts SET disabled_at=NULL;
        INSERT INTO workload_identity_tokens(token_hash,assertion_hash,assertion_id_hash,workspace,binding,expires_at,assertion_expires_at)
          VALUES (${digest('t')},${digest('a')},${digest('i')},${ws},1,now()+interval '1 minute',now()+interval '2 minutes');`);
      for (const principal of [groupMember, direct, legacy]) {
        const [decision, visibleAfter] = probe(principal);
        const [denied, , blocked, subjects, orgDeny] = (decision ?? '').split(':');
        if (denied !== '1' || blocked !== 't' || visibleAfter !== '0'
            || (principal === groupMember && subjects !== '1') || (principal === direct && orgDeny !== '1')) {
          throw new Error(`Archived parent did not deny ${principal}: ${decision} ${visibleAfter}`);
        }
      }
      const exchanged = sql(`SELECT count(*) FROM issue_workload_token(${ws},1,1,'${audience}','1','2',
        'repo:owner/repo:ref:refs/heads/main',extract(epoch FROM now()+interval '5 minutes')::bigint,
        ${digest('a2')},${digest('i2')},${digest('t2')},'${rid(11)}')`);
      if (workloadApps() !== '0' || exchanged !== '0') throw new Error('Archived workload credential still authorized');
      if ((await readWorkspace(ws, owner)).status !== 404) throw new Error('Archived workspace remained readable');
      if ((await readWorkspace(otherWorkspace, other)).status !== 200) throw new Error('Archive crossed customer boundary');
      if (sql(`SELECT count(*) FROM cloud_organizations WHERE archived_at IS NULL AND id IN (SELECT organization FROM organization_onboardings)`) !== '2') {
        throw new Error('Archive affected another customer');
      }
      if ((await send(endpoint, portalOwner, input, secret)).status !== 409) throw new Error('Archived onboarding receipt was replayed');
      if (sql(`SELECT has_function_privilege('spitzli_api','operator_archive_onboarded_organization(bigint,text,text,text,text,text,text)','EXECUTE')`) !== 'f') {
        throw new Error('The API role can archive organizations');
      }

      log('organization-only mode passed concurrent onboarding, replay, identity isolation, personal-workspace denial and operator archive');
    } else if (mode === 'instances') {
      const { testInstances } = await import('./instances-evidence');
      await testInstances({ dir, server, env, base, adminDsn, revealDsn, operatorRevealDsn, publicOrigin, ca: await Bun.file(trust).text(),
        issuer, ready, run, launch, port, until });
      log('instances passed grants, split reveal logins, staff-only catalog and activation events, revision compatibility, tenant isolation, role matrix, receipts, reveal policy, IAM-locked reveals and step-up, ciphertext binding, transfer, creation and archive guards, SaaS mode and its single owner, customer invitation join and start, database viewer grants, tickets, re-admission and SaaS ban, deletion grace and log scan');
    } else if (mode === 'instance-worker') {
      const { testInstanceWorker } = await import('./instance-worker-evidence');
      await testInstanceWorker({ dir, server, env, base, adminDsn, revealDsn, publicOrigin, ca: await Bun.file(trust).text(), issuer,
        ready, run, launch });
      log('instance worker passed v2 delivery, one-time values, superseded generations, generation fencing, ownership on finish, progress, failures, SaaS generation, key rotation, deletion grace, lease and in-flight guards and wipe');
    } else if (mode === 'rabbitmq' || mode === 'rabbitmq-topic' || mode === 'rabbitmq-stream' || mode === 'database-queue') {
      const { testRabbitMq, testDatabaseQueue } = await import('./rabbitmq-evidence');
      await (mode === 'database-queue' ? testDatabaseQueue : testRabbitMq)({
        dir, server, project, token: test.TEST_TOKEN, publicOrigin, ca: await Bun.file(trust).text(),
        adminDsn, settings: { ...base, ...fixture }, run, launch, port, until,
      }, mode === 'rabbitmq-topic' || mode === 'rabbitmq-stream' ? 'spitzli.events' : undefined, mode === 'rabbitmq-stream');
      if (mode === 'database-queue') log('PostgreSQL accepted a durable AppProvisioned event with the default queue');
      else log(`RabbitMQ (${mode === 'rabbitmq-stream' ? 'retained stream + replay' : mode === 'rabbitmq-topic' ? 'topic exchange' : 'direct queue' }) confirmed AppProvisioned after broker outage`);
    } else if (mode === 'file-objects') {
      const { testFileObjects } = await import('./file-objects-evidence');
      await testFileObjects({ dir, server, base, adminDsn, issuer, port, run, launch, until });
      log('S3 and SFTP File API passed upload, replay, restart, tenant isolation, quota and cleanup');
    } else if (mode === 'installation-config') {
      const { testInstallationConfig } = await import('./installation-config-evidence');
      await testInstallationConfig({
        dir, server, project, neighbor, base, adminDsn, issuer, userToken: test.TEST_TOKEN, port, run, launch, until,
      });
      log('configuration import, placement pinning, revision checks and typed provider settings passed');
    } else if (mode === 'plugin') {
      const [plugin, provider] = process.argv.slice(3);
      if (!plugin || !provider) throw new Error('Usage: bun tools/sandbox.ts plugin PLUGIN_DIR PROVIDER_BINARY');
      const { testPlugin } = await import('./plugin-evidence');
      await testPlugin({ dir, server, project, neighbor, base, adminDsn, issuer, port, run, launch, until,
        plugin: resolve(plugin), provider: resolve(provider) });
      log('external plugin validated, installed, configured and called through Core');
    } else if (mode === 'demo-ui') {
      const demo = await startDemoUi({ dir, server, base: { ...base, ...fixture }, adminDsn, issuer, port, run, launch, until });
      stopDemo = demo.stop;
      log(`Spitzli Cloud test console at ${demo.origin}. Stop with Ctrl+C.`);
      if (process.argv.includes('--test')) {
        const { demoUiEvidence } = await import('./demo-ui-evidence');
        await demoUiEvidence(demo.origin);
        log('demo browser checks passed');
      } else {
        await new Promise(() => {});
      }
    } else if (mode === 'rollout') {
      await rolloutEvidence({
        server, dir, base: { ...base, ...fixture }, publicOrigin, project, neighbor, adminDsn,
        issuer, run, launch, port, until, runtimeDatabase, snapshotDatabase, log,
        previousServer: process.argv[3] ? resolve(process.argv[3]) : undefined,
      });
      await launch(['cargo', 'test', '--locked', '-p', 'server', 'github_reports_recover_http_writes', '--', '--ignored'],
        { ...base, ...fixture, CLOUD_ADMIN_DSN: adminDsn }, true);
    } else if (extensionMode) {
      const extensionContext = {
        dir, server, base, env, services, ready, run, adminDsn, origin: publicOrigin,
        project, neighbor, ca: await Bun.file(trust).text(), caPath: trust,
        grpcTarget: test.TEST_GRPC_TLS, providerPort: remote,
        token: test.TEST_TOKEN, otherToken: test.TEST_OTHER_TOKEN, mcpToken: test.TEST_MCP_TOKEN,
        extensionMcpToken: issuer.token('developer-a', mcpAudience, 'example.projectstatus.v1.status.read'),
        otherExtensionMcpToken: issuer.token('developer-b', mcpAudience, 'example.projectstatus.v1.status.read'),
      };
      if (mode === 'extension-private') {
        await privateExtensionEvidence(extensionContext);
      } else {
        await extensionEvidence(extensionContext);
        await extensionLifecycle(extensionContext, port, until);
      }
    } else if (mode === 'docker') {
      await dockerEvidence(remote);
    } else if (mode === 'kubernetes' || mode === 'domain-routing') {
      await kubernetesEvidence(remote);
    } else if (mode === 'dragonfly' || mode === 'dragonfly-tls') {
      await dragonflyEvidence(http, mode === 'dragonfly-tls');
    } else if (mode === 'postgres-load' || splitWorkerBenchmark) {
      await benchmarkPostgres({
        postgres: pg, database: adminDsn, fixture: fixture.FIXTURE_DSN,
        project, token: test.TEST_TOKEN, until, sustainedLanes,
        pg: (dsn, sql) => run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', dsn, '-c', sql]),
        bootstrap: dsn => run([server, 'bootstrap', 'developer-a', '256'], { ...base, CLOUD_ADMIN_DSN: dsn }),
        async launchCore(dsn, fixtureDsn) {
          const listen = await port();
          const origin = `http://127.0.0.1:${listen}`;
          const settings = { ...base, ...runtimeDatabase(dsn), FIXTURE_DSN: fixtureDsn,
            CLOUD_HTTP_LISTEN: `127.0.0.1:${listen}`,
            CLOUD_GRPC_DISABLED: '1' };
          const child = await launch(splitWorkerBenchmark ? [server, 'api'] : [server], {
            ...settings, ...(splitWorkerBenchmark ? { CLOUD_WORKER_DSN: '' } : {}),
          });
          await until('benchmark Core', async () => (await fetch(origin + '/healthz')).ok);
          return {
            origin,
            async stop(signal) {
              if (services.delete(child)) {
                child.kill(signal);
                await child.exited;
              }
            },
          };
        },
        launchWorker: splitWorkerBenchmark ? async (dsn, fixtureDsn, lanes) => {
          const workerDir = mkdtempSync(resolve(dir, 'worker-'));
          const config = resolve(workerDir, 'cloud.yml');
          const logFile = resolve(workerDir, 'worker.log');
          writeFileSync(config, `worker_concurrency: ${lanes}\n`);
          const logFd = openSync(logFile, 'w', 0o600);
          const child = (() => {
            try {
              return Bun.spawn([server, '--config', config, 'worker'], {
                env: {
                  ...env, CLOUD_WORKER_DSN: runtimeDatabase(dsn).CLOUD_WORKER_DSN, FIXTURE_DSN: fixtureDsn,
                  ...(sustainedBenchmark ? { RUST_LOG: 'info,server::application::worker=debug' } : {}),
                },
                stdout: 'ignore', stderr: logFd,
              });
            } finally {
              closeSync(logFd);
            }
          })();
          services.add(child);
          const waitForLog = (message: string) => until(message, async () => (await Bun.file(logFile).text()).includes(message));
          try {
            await waitForLog('provisioning worker started');
          } catch (error) {
            console.error(await Bun.file(logFile).text());
            throw error;
          }
          return {
            waitForDrain: () => waitForLog('draining provisioning worker'),
            readLog: () => Bun.file(logFile).text(),
            async stop(signal) {
              if (services.delete(child)) {
                child.kill(signal ?? 'SIGTERM');
                const status = await child.exited;
                if (!signal && status !== 0) throw new Error(`Provisioning worker exited with status ${status}\n${await Bun.file(logFile).text()}`);
              }
            },
          };
        } : undefined,
      });
    } else if (mode === 'serve') {
      await launch([server], { ...base, ...fixture });
      await ready();
      const settings = resolve(dir, 'client.env');
      writeFileSync(settings, Object.entries(test).filter(([key]) => key.startsWith('TEST_'))
        .map(([key, value]) => `export ${key}='${value}'`).join('\n') + '\n', { mode: 0o600 });
      log(`started at ${publicOrigin}. Client settings: ${settings}. Stop with Ctrl+C.`);
      await new Promise(() => {});
    } else {
      async function stopChild(child: ReturnType<typeof Bun.spawn>) {
        child.kill();
        await child.exited;
        services.delete(child);
      }
      let core = await launch([server], { ...base, ...fixture });
      await ready();
      await launch(['bun', 'test', 'tests/conformance.test.ts'], { ...test, TEST_MODE: 'native' }, true);
      await launch(['bun', 'test', 'tests/sdk.test.ts', '-t', 'Chromium'], { ...test, TEST_MODE: 'native' }, true);
      await launch(['bun', 'test', 'tests/sdk-connect.test.ts'], { ...test, TEST_MODE: 'native', TEST_CONNECT: '1' }, true);
      await stopChild(core);

      const providerCommand = [resolve('target/debug/remote-provider')];
      const providerConfig = { PROVIDER_LISTEN: `127.0.0.1:${remote}`, PROVIDER_TOKEN: token };
      let external = await launch(providerCommand, { ...fixture, ...providerConfig });
      const remoteConfig = { CLOUD_PROVIDER_ENDPOINT: `http://127.0.0.1:${remote}`, PROVIDER_TOKEN: token };
      core = await launch([server], { ...base, ...remoteConfig });
      await ready();
      await launch(['bun', 'test', 'tests/conformance.test.ts'], { ...test, TEST_MODE: 'remote' }, true);
      await stopChild(external);
      const ca = await Bun.file(trust).text();
      const bearer = { authorization: `Bearer ${test.TEST_TOKEN}` };
      const path = `/v1/projects/${project}/apps`;
      const create = (key: string) => fetch(publicOrigin + path, { method: 'POST', tls: { ca }, headers: {
        ...bearer, 'idempotency-key': key, 'content-type': 'application/json',
      }, body: JSON.stringify({ image, name: 'recovery' }) });
      const accepted = await create('provider-outage');
      const location = accepted.headers.get('location');
      if (accepted.status !== 202 || !location) throw new Error('Outage request was not durably accepted');
      async function operation() {
        const response = await fetch(publicOrigin + location, { tls: { ca }, headers: bearer });
        return asRecord(await response.json());
      }
      await until('durable retry after provider outage', async () => {
        const current = await operation();
        return current.state === 'OPERATION_STATE_PENDING' && typeof current.attempts === 'number' && current.attempts >= 1;
      });
      external = await launch(providerCommand, { ...fixture, ...providerConfig });
      await until('recovered provider operation', async () => (await operation()).state === 'OPERATION_STATE_SUCCEEDED');
      const original = asRecord(await operation());
      if (typeof original.attempts !== 'number' || original.attempts < 2) throw new Error('Provider retry was not recorded');
      await stopChild(core);
      await stopChild(external);
      for (const name of ['cloud', 'fixture']) {
        run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', `CREATE DATABASE ${name}_restored`]);
        const restore = snapshotDatabase(name);
        restore(`${name}_restored`);
      }
      const restored = { ...base, ...runtimeDatabase(`${adminDsn}_restored`) };
      await launch(providerCommand, { ...providerConfig, FIXTURE_DSN: `${fixture.FIXTURE_DSN}_restored` });
      core = await launch([server], { ...restored, ...remoteConfig, CLOUD_PROVIDER_DRAIN: '1' });
      await ready();
      const replay = await create('provider-outage');
      if (replay.status !== 202 || replay.headers.get('location') !== location
          || JSON.stringify(await operation()) !== JSON.stringify(original)) {
        throw new Error('Restore changed the durable receipt');
      }
      if ((await create('drained-provider')).status !== 503) throw new Error('Drain allowed new placement');
      const receipt = asRecord(await replay.json());
      const app = asRecord(receipt.app).value;
      if (typeof app !== 'string') throw new Error('Restore changed the resource identity');
      const update = await fetch(`${publicOrigin}${path}/${app}`, { method: 'PUT', tls: { ca }, headers: {
        ...bearer, 'idempotency-key': 'drained-app-update', 'content-type': 'application/json', 'if-match': '"1"',
      }, body: JSON.stringify({ image, replicas: 2 }) });
      const updateLocation = update.headers.get('location');
      if (update.status !== 202 || !updateLocation) throw new Error('Drain prevented managing an existing allocation');
      await until('update of restored provider state', async () => {
        const response = await fetch(publicOrigin + updateLocation, { tls: { ca }, headers: bearer });
        return asRecord(await response.json()).state === 'OPERATION_STATE_SUCCEEDED';
      });
      log('provider outage, durable retry, paired database restore and drain passed');
      await stopChild(core);
      core = await launch([server], { ...restored, ...remoteConfig, CLOUD_REST_DISABLED: '1' });
      await ready();
      await launch(['bun', 'test', 'tests/sdk.test.ts'], { ...test, TEST_MODE: 'remote' }, true);
      const nodeScript = resolve(dir, 'node-client.mjs');
      run(['bun', 'build', 'tests/node-client.ts', '--target=node', `--outfile=${nodeScript}`]);
      await launch(['node', nodeScript], test, true);
      await launch(['bun', 'tests/rust-cli.ts'], test, true);
      const boundHttp = await port();
      const boundGrpc = await port();
      const boundConfig = resolve(dir, 'product-clients.yml');
      const client = 'sandbox-native-cli';
      writeFileSync(boundConfig, JSON.stringify({ api_clients: [client] }));
      const bound = await launch([server, '--config', boundConfig, 'api'], {
        ...restored, ...remoteConfig, CLOUD_HTTP_LISTEN: `127.0.0.1:${boundHttp}`,
        CLOUD_GRPC_LISTEN: `127.0.0.1:${boundGrpc}`,
      });
      const boundOrigin = `http://127.0.0.1:${boundHttp}`;
      try {
        await until('Core with product client binding', async () => (await fetch(boundOrigin + '/healthz')).ok);
        const status = async (aud: string | string[], claims: Record<string, unknown> = {}) => {
          const token = issuer.token('developer-a', aud, undefined, 60, claims);
          return (await fetch(`${boundOrigin}/v1/projects/${project}/apps`, {
            headers: { authorization: `Bearer ${token}` },
          })).status;
        };
        if (await status([apiAudience, client], { client_id: client, azp: client }) !== 200
          || await status(apiAudience) !== 401
          || await status(apiAudience, { azp: 'other-client' }) !== 401
          || await status([apiAudience, 'another-resource'], { azp: client }) !== 401
          || await status(apiAudience, { azp: client, act: { sub: 'impersonator' } }) !== 401) {
          throw new Error('Product client binding admitted an unintended access token');
        }
        log('product client restriction accepted only the intended signed bearer token');
      } finally {
        await stopChild(bound);
      }

      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE cloud_clock',
        '-c', 'CREATE DATABASE cloud_migrations', '-c', 'CREATE DATABASE cloud_extension_migrations',
        '-c', 'CREATE DATABASE cloud_offering_migrations',
        '-c', 'CREATE DATABASE cloud_forge_migrations', '-c', 'CREATE DATABASE cloud_owner_migrations']);
      const relayPassword = randomBytes(24).toString('hex');
      const consumerPassword = randomBytes(24).toString('hex');
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
        CREATE ROLE sandbox_builder_group NOLOGIN IN ROLE spitzli_builder;
        CREATE ROLE sandbox_api_mixed LOGIN PASSWORD '${apiPassword}' IN ROLE spitzli_api, spitzli_builder;
        CREATE ROLE sandbox_worker_mixed LOGIN PASSWORD '${workerPassword}' IN ROLE spitzli_worker, sandbox_builder_group;
        CREATE ROLE spitzli_event_relay NOLOGIN;
        CREATE ROLE spitzli_queue_consumer NOLOGIN;
        CREATE ROLE sandbox_queue_relay LOGIN PASSWORD '${relayPassword}' IN ROLE spitzli_event_relay;
        CREATE ROLE sandbox_queue_consumer LOGIN PASSWORD '${consumerPassword}' IN ROLE spitzli_queue_consumer;
      `]);
      const { CLOUD_DSN, CLOUD_WORKER_DSN } = runtimeDatabase(adminDsn);
      const queueRelay = new URL(CLOUD_DSN);
      queueRelay.username = 'sandbox_queue_relay';
      queueRelay.password = relayPassword;
      const queueConsumer = new URL(CLOUD_WORKER_DSN);
      queueConsumer.username = 'sandbox_queue_consumer';
      queueConsumer.password = consumerPassword;
      const mixedApi = new URL(CLOUD_DSN);
      mixedApi.username = 'sandbox_api_mixed';
      const mixedWorker = new URL(CLOUD_WORKER_DSN);
      mixedWorker.username = 'sandbox_worker_mixed';
      // RabbitMQ's stream integration test needs the dedicated broker fixture.
      await launch(['cargo', 'test', '--locked', '--lib', '-p', 'server', '-p', 'spitzli-postgres', '--', '--ignored', '--test-threads=1'], {
        ...test, ...remoteConfig, FIXTURE_DSN: `${fixture.FIXTURE_DSN}_restored`,
        CLOUD_ADMIN_DSN: adminDsn,
        CLOUD_MIXED_API_DSN: mixedApi.href,
        CLOUD_MIXED_WORKER_DSN: mixedWorker.href,
        CLOUD_EVENT_RELAY_DSN: queueRelay.href,
        CLOUD_QUEUE_CONSUMER_DSN: queueConsumer.href,
        CLOUD_CLOCK_DSN: `${dbAuthority}/cloud_clock`,
        CLOUD_MIGRATIONS_DSN: `${dbAuthority}/cloud_migrations`,
        CLOUD_OFFERING_MIGRATIONS_DSN: `${dbAuthority}/cloud_offering_migrations`,
        CLOUD_EXTENSION_MIGRATIONS_DSN: `${dbAuthority}/cloud_extension_migrations`,
        CLOUD_FORGE_MIGRATIONS_DSN: `${dbAuthority}/cloud_forge_migrations`,
        CLOUD_FORGE_BUILDER_DSN: runtimeDatabase(`${dbAuthority}/cloud_forge_migrations`).CLOUD_BUILDER_DSN,
        CLOUD_OWNER_MIGRATIONS_DSN: `${dbAuthority}/cloud_owner_migrations`,
        CLOUD_PLUGIN_DATABASE_TEST_DSN: `${dbAuthority}/cloud_plugin_schemas`,
        SPITZLI_RUNTIME_DISPOSABLE: `${dbAuthority}/private_runtime_test`,
        CLOUD_OWNER_MIGRATIONS_API_DSN: runtimeDatabase(`${dbAuthority}/cloud_owner_migrations`).CLOUD_DSN,
      }, true);
      await stopChild(core);
      core = await launch([server], { ...restored, ...remoteConfig, CLOUD_GRPC_DISABLED: '1' });
      await ready();
      const restOnly = await create('rest-with-grpc-disabled');
      if (restOnly.status !== 202) throw new Error('REST depended on the gRPC listener');
      log('native, remote, REST-disabled and gRPC-disabled suites passed');
      await stopChild(core);
      const accountsConfig = resolve(dir, 'accounts.yml');
      writeFileSync(accountsConfig, JSON.stringify({
        accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo` },
      }));
      await launch([server, '--config', accountsConfig, 'api'], { ...base, ...fixture, CLOUD_GRPC_DISABLED: '1' });
      await ready();
      const accountFetch = (path: string, token: string, method = 'GET') => fetch(publicOrigin + path, {
        method, tls: { ca }, headers: { authorization: `Bearer ${token}` },
      });
      const personal = '/v1/account/personal-workspace';
      const catalog = '/v1/account/workspaces';
      const badAccounts = [
        [issuer.token('new-api', apiAudience), 401],
        [issuer.token('new-mcp', mcpAudience, allScopes), 401],
        [issuer.token('id-token', accountAudience, undefined, 300, { azp: accountClient }), 401],
        [issuer.accountToken('mixed-audience', true, { aud: [accountAudience, apiAudience] }), 401],
        [issuer.accountToken('wrong-client', true, { azp: 'someone-else' }), 401],
        [issuer.accountToken('conflicting-client', true, { client_id: 'someone-else' }), 401],
        [issuer.accountToken('exchanged', true, { act: { sub: 'service' } }), 401],
        [issuer.accountToken('unverified', false), 403],
        [issuer.accountToken('developer-a'), 403],
      ] as const;
      for (const [token, status] of badAccounts) {
        if ((await accountFetch(personal, token, 'POST')).status !== status) {
          throw new Error(`Invalid first-login token did not get HTTP ${status}`);
        }
      }
      const firstAccount = issuer.accountToken('workspace-first', true, {}, 'workspace-first@example.invalid');
      const secondAccount = issuer.accountToken('workspace-second', true, {}, 'workspace-second@example.invalid');
      if ((await accountFetch(catalog, firstAccount)).status !== 403) throw new Error('GET created an account');
      const created = await Promise.all(Array.from({ length: 4 }, () => accountFetch(personal, firstAccount, 'POST')));
      const first = asRecord(await created[0]?.json());
      const peers = await Promise.all(created.slice(1).map(reply => reply.json()));
      const otherReply = await accountFetch(personal, secondAccount, 'POST');
      const other = asRecord(await otherReply.json());
      const { workspace: firstWorkspace, project: firstProject } = first;
      const { workspace: otherWorkspace, project: otherProject } = other;
      const validId = (id: unknown): id is string => typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id);
      if (created.some(reply => reply.status !== 200) || otherReply.status !== 200
          || peers.some(item => JSON.stringify(item) !== JSON.stringify(first))
          || !validId(firstWorkspace) || !validId(firstProject) || !validId(otherWorkspace) || !validId(otherProject)
          || firstWorkspace === otherWorkspace) {
        throw new Error('Concurrent first login did not converge on one workspace');
      }
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
        INSERT INTO teams (id,organization) VALUES (66,${firstWorkspace});
        INSERT INTO members (team,principal)
          SELECT 66, principal FROM identities WHERE subject='workspace-first';
        INSERT INTO project_roles (project,team,role) VALUES (${otherProject},66,'viewer');
      `]);
      const firstList = asRecord(await (await accountFetch(catalog, firstAccount)).json());
      const firstProjects = asRecord(await (await accountFetch(`${catalog}/${firstWorkspace}/projects`, firstAccount)).json());
      const otherList = asRecord(await (await accountFetch(catalog, secondAccount)).json());
      if (JSON.stringify(firstList.items) !== JSON.stringify([{ id: firstWorkspace, personal: true, name: 'Personal workspace' }])
          || JSON.stringify(firstProjects.items) !== JSON.stringify([{ id: firstProject, name: null, icon: 'grid' }])
          || JSON.stringify(otherList.items) !== JSON.stringify([{ id: otherWorkspace, personal: true, name: 'Personal workspace' }])
          || (await accountFetch(`${catalog}/${otherWorkspace}/projects`, firstAccount)).status !== 404
          || (await accountFetch(`/v1/projects/${firstProject}/apps/1`, firstAccount)).status !== 401
          || (await accountFetch(`/v1/projects/${firstProject}/apps/1`, issuer.token('workspace-first', apiAudience))).status !== 404) {
        throw new Error('Account catalog leaked tenant data or substituted an app credential');
      }
      const correlation = created.map(reply => reply.headers.get('x-request-id')).filter(id => id && /^[a-f0-9]{32}$/.test(id));
      const audit = run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
        `SELECT request_id FROM audit WHERE project=(SELECT w.default_project FROM personal_workspaces w
          JOIN identities i ON i.principal=w.principal WHERE i.subject='workspace-first')
          AND action='iam.personal_workspace.created'`]);
      if (!correlation.includes(audit)) throw new Error('First-login audit was missing, duplicated or uncorrelated');
      const legacyProject = run([server, 'bootstrap', 'workspace-first', '2'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
      if (!validId(legacyProject)) throw new Error('Bootstrap returned an invalid project');
      const afterPersonal = async () => asRecord(await (await accountFetch(`${catalog}?after=${firstWorkspace}`, firstAccount)).json()).items;
      const inherited: unknown = await afterPersonal();
      const additional = Array.isArray(inherited) ? asRecord(inherited[0]) : {};
      if (!Array.isArray(inherited) || inherited.length !== 1 || typeof additional.id !== 'string' || additional.personal !== false) {
        throw new Error('Account catalog omitted a project granted through the existing IAM model');
      }
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
        `DELETE FROM project_roles WHERE project=${legacyProject} AND principal=(
           SELECT principal FROM identities WHERE subject='workspace-first')`]);
      if (JSON.stringify(await afterPersonal()) !== '[]'
          || (await accountFetch(`${catalog}/${additional.id}/projects`, firstAccount)).status !== 404) {
        throw new Error('Revoked project remained visible in the account catalog');
      }
      log('account workspace onboarding, concurrent replay, cursor listing, live revocation and tenant isolation passed');
      const [replicaA, replicaB, replicaBGrpc] = await Promise.all([port(), port(), port()]);
      if (!replicaA || !replicaB || !replicaBGrpc) throw new Error('Could not bind workspace evidence replicas');
      const launchReplica = async (listen: number, grpcPort?: number, restDisabled = false, configPath = accountsConfig) => {
        const origin = `http://127.0.0.1:${listen}`;
        await launch([server, '--config', configPath, 'api'], {
          ...base, ...fixture, CLOUD_HTTP_LISTEN: `127.0.0.1:${listen}`, CLOUD_PUBLIC_ORIGIN: origin,
          ...(grpcPort ? { CLOUD_GRPC_LISTEN: `127.0.0.1:${grpcPort}` } : { CLOUD_GRPC_DISABLED: '1' }),
          ...(restDisabled ? { CLOUD_REST_DISABLED: '1' } : {}),
        });
        await until('workspace evidence replica', async () => (await fetch(origin + '/healthz')).ok);
        return origin;
      };
      const firstOrigin = await launchReplica(replicaA);
      const secondOrigin = await launchReplica(replicaB, replicaBGrpc);
      const { testWorkloadIdentity } = await import('./workload-identity-evidence');
      await testWorkloadIdentity({
        firstOrigin, secondOrigin, ownerAccount: firstAccount, memberAccount: secondAccount,
        ownerProduct: issuer.token('workspace-first', apiAudience), workspace: firstWorkspace, otherWorkspace,
        sql: query => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', query]),
      });
      log('workload identity configuration, isolation and revocation across two Core replicas passed');
      const { testWorkspaceInvitations } = await import('./workspace-invitations-evidence');
      await testWorkspaceInvitations({
        issuer, firstOrigin, secondOrigin, secondGrpc: `127.0.0.1:${replicaBGrpc}`, until,
        ownerAccount: firstAccount, memberAccount: secondAccount,
        ownerProduct: issuer.token('workspace-first', apiAudience), memberProduct: issuer.token('workspace-second', apiAudience),
        workspace: firstWorkspace, project: firstProject, otherWorkspace, otherProject,
        sql: query => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', query]),
      });
      log('workspace invitations, concurrent redemption, live revocation and multi-owner checks across two Core replicas passed');
      const { testOrganizations } = await import('./organization-evidence');
      const [iamHttp, iamGrpc] = await Promise.all([port(), port()]);
      const nativeConfig = resolve(dir, 'native-iam.yml');
      writeFileSync(nativeConfig, JSON.stringify({
        ...JSON.parse(readFileSync(accountsConfig, 'utf8')), workload_exchange: true,
      }));
      const iamConnectOrigin = await launchReplica(iamHttp, iamGrpc, true, nativeConfig);
      await testOrganizations({
        firstOrigin, secondOrigin, iamConnectOrigin, iamGrpc: `127.0.0.1:${iamGrpc}`,
        ownerAccount: firstAccount, memberAccount: secondAccount,
        ownerProduct: issuer.token('workspace-first', apiAudience), memberProduct: issuer.token('workspace-second', apiAudience),
        sql: query => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', query]),
      });
      log('organization IAM, cross-replica invitations and independent workspace and project scopes passed');
    }

    async function dragonflyEvidence(httpPort: number, encrypted: boolean) {
      const password = randomBytes(24).toString('hex');
      const cacheCertDir = resolve(dir, 'cache-tls');
      const trust = resolve(cacheCertDir, 'ca.pem');
      if (encrypted) {
        mkdirSync(cacheCertDir);
        const caKey = resolve(dir, 'cache-ca-key.pem');
        const serverKey = resolve(cacheCertDir, 'server-key.pem');
        const request = resolve(cacheCertDir, 'server.csr');
        const extensions = resolve(cacheCertDir, 'server.ext');
        writeFileSync(extensions, 'basicConstraints=critical,CA:FALSE\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
        run(['openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
          '-subj', '/CN=Dragonfly sandbox CA', '-keyout', caKey, '-out', trust], {}, true);
        run(['openssl', 'req', '-nodes', '-newkey', 'rsa:2048', '-subj', '/CN=127.0.0.1',
          '-keyout', serverKey, '-out', request], {}, true);
        run(['openssl', 'x509', '-req', '-in', request, '-CA', trust, '-CAkey', caKey, '-CAcreateserial',
          '-days', '1', '-extfile', extensions, '-out', resolve(cacheCertDir, 'server.pem')], {}, true);
      }
      const tlsMount = encrypted ? [
        '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        '--mount', `type=bind,source=${cacheCertDir},target=/sandbox,readonly`,
      ] : [];
      const tlsFlags = encrypted ? ['--tls', '--tls_cert_file=/sandbox/server.pem', '--tls_key_file=/sandbox/server-key.pem'] : [];
      run(['docker', 'run', '--detach', '--name', dragonfly, '-e', 'DFLY_requirepass',
        '-p', '127.0.0.1::6379', ...tlsMount, 'docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.2',
        '--proactor_threads=1', '--cache_mode=true', '--maxmemory=300mb', '--dbfilename=', ...tlsFlags],
      { DFLY_requirepass: password });
      dragonflyStarted = true;
      const authority = run(['docker', 'port', dragonfly, '6379/tcp']);
      const endpoint = `${encrypted ? 'rediss' : 'redis'}://${authority}/0`;
      const cacheUrl = new URL(endpoint);
      cacheUrl.password = password;
      const config = resolve(dir, 'cloud.yml');
      const passwordFile = 'dragonfly-password';
      const integrityFile = 'cache-integrity-key';
      writeFileSync(resolve(dir, passwordFile), password + '\n', { mode: 0o600 });
      writeFileSync(resolve(dir, integrityFile), randomBytes(32), { mode: 0o600 });
      writeFileSync(config, [
        'cache:',
        '  backend: dragonfly',
        `  url: ${endpoint}`,
        `  password_file: ${passwordFile}`,
        `  integrity_key_file: ${integrityFile}`,
      ].join('\n') + '\n', { mode: 0o600 });
      const cacheOptions = {
        autoReconnect: false,
        ...(encrypted ? { tls: { ca: await Bun.file(trust).text() } } : {}),
      };
      await until('Dragonfly', async () => {
        const probe = new Bun.RedisClient(cacheUrl.toString(), cacheOptions);
        try {
          return await probe.send('PING', []) === 'PONG';
        } finally {
          probe.close();
        }
      });
      run(['cargo', 'test', '--locked', '-p', 'dragonfly-cache-provider',
        'pubsub::tests::pubsub_contract', '--', '--ignored', '--exact'], {
        SPITZLI_TEST_PUBSUB_URL: cacheUrl.toString(), ...(encrypted ? { SSL_CERT_FILE: trust } : {}),
      });
      log(`Dragonfly (${encrypted ? 'TLS' : 'loopback'}) Pub/Sub passed exact topic scope, overflow and fresh subscription`);
      const cache = new Bun.RedisClient(cacheUrl.toString(), cacheOptions);
      try {
        const messagingUser = 'pubsub-fixture';
        const messagingPassword = randomBytes(24).toString('hex');
        const rotatedPassword = randomBytes(24).toString('hex');
        const topic = 'spitzli:pubsub:v1:test:example.signal:one:updates';
        const connectMessaging = (password: string) => {
          const endpoint = new URL(cacheUrl);
          endpoint.username = messagingUser;
          endpoint.password = password;
          return new Bun.RedisClient(endpoint.href, cacheOptions);
        };
        assert.equal(await cache.send('ACL', ['SETUSER', messagingUser, 'on', '>' + messagingPassword,
          '-@all', '+publish', '+subscribe', '&spitzli:pubsub:v1:test:example.signal:one:*']), 'OK');
        const original = connectMessaging(messagingPassword);
        try {
          assert.equal(await original.send('PUBLISH', [topic, 'signal']), 0);
          await assert.rejects(original.send('PUBLISH', [topic.replace(':one:', ':neighbor:'), 'signal']));
          await assert.rejects(original.send('GET', ['spitzli:cache:fixture']));
        } finally {
          original.close();
        }
        assert.equal(await cache.send('ACL', ['SETUSER', messagingUser, 'resetpass', '>' + rotatedPassword]), 'OK');
        const stale = connectMessaging(messagingPassword);
        const rotated = connectMessaging(rotatedPassword);
        try {
          await assert.rejects(stale.send('PUBLISH', [topic, 'signal']));
          assert.equal(await rotated.send('PUBLISH', [topic, 'signal']), 0);
        } finally {
          stale.close();
          rotated.close();
        }
        log(`Dragonfly (${encrypted ? 'TLS' : 'loopback'}) Pub/Sub channel ACL and credential rotation passed`);
        const launchCore = (listen: number) => launch([server, '--config', config], {
          ...base, ...fixture, CLOUD_HTTP_LISTEN: `127.0.0.1:${listen}`,
          CLOUD_GRPC_DISABLED: '1',
          ...(encrypted ? { SSL_CERT_FILE: trust } : {}),
        });
        const first = `http://127.0.0.1:${httpPort}`;
        await launchCore(httpPort);
        await until('first Core with Dragonfly', async () => (await fetch(first + '/healthz')).ok);
        const headers = { authorization: `Bearer ${test.TEST_TOKEN}` };
        const response = await fetch(`${first}/v1/projects/${project}/apps`, {
          method: 'POST', headers: { ...headers, 'idempotency-key': 'shared-cache', 'content-type': 'application/json' },
          body: JSON.stringify({ image, name: 'dragonfly-demo' }),
        });
        const location = response.headers.get('location');
        if (response.status !== 202 || !location) throw new Error('First Core could not authenticate against the issuer');
        const cacheKey = `spitzli:oidc:jwks:v1:${issuer.origin}`;
        const ttl: unknown = await cache.send('PTTL', [cacheKey]);
        if (typeof ttl !== 'number' || ttl <= 0 || ttl > 30_000) throw new Error('Dragonfly key set is missing its bounded TTL');

        issuer.setAvailable(false);
        const secondPort = await port();
        const second = `http://127.0.0.1:${secondPort}`;
        await launchCore(secondPort);
        await until('second Core with Dragonfly', async () => (await fetch(second + '/healthz')).ok);
        if ((await fetch(second + location, { headers })).status !== 200) {
          throw new Error('Second Core did not authenticate using the shared cache');
        }
        const expired = await fetch(second + location, { headers: { authorization: `Bearer ${test.TEST_EXPIRED_TOKEN}` } });
        if (expired.status !== 401) throw new Error('Cache allowed an expired token');

        const pluginPrefix = 'spitzli:plugin-cache:v1:test:example.backup.v1:default:';
        const pluginUrl = new URL(cacheUrl);
        pluginUrl.username = 'plugin-backup';
        pluginUrl.password = randomBytes(24).toString('hex');
        await cache.send('ACL', ['SETUSER', pluginUrl.username, 'on', `>${pluginUrl.password}`,
          `~${pluginPrefix}*`, '+GETRANGE', '+SET', '+DEL']);
        await launch([
          'cargo', 'test', '--locked', '-p', 'plugin-server',
          'dragonfly_plugin_credential_cannot_escape_its_scope', '--', '--ignored',
        ], {
          SPITZLI_TEST_PLUGIN_CACHE_URL: pluginUrl.toString(),
          SPITZLI_TEST_CORE_CACHE_KEY: cacheKey,
          ...(encrypted ? { SSL_CERT_FILE: trust } : {}),
        }, true);
        const plugin = new Bun.RedisClient(pluginUrl.toString(), cacheOptions);
        try {
          await assert.rejects(plugin.send('SCAN', ['0']), /permission/i);
          await assert.rejects(plugin.send('FLUSHALL', []), /permission/i);
        } finally {
          plugin.close();
        }

        issuer.setAvailable(true);
        const issuerReply = await fetch(issuer.origin + '/jwks');
        assert.equal(issuerReply.status, 200);
        const forged = JSON.stringify({
          issuer: issuer.origin, issued_ms: Date.now() - 1, expires_ms: Date.now() + 10_000,
          keys: await issuerReply.json() as unknown,
        });
        await cache.set(cacheKey, forged);
        issuer.setAvailable(false);
        const coldCore = async (label: string) => {
          const listen = await port();
          const base = `http://127.0.0.1:${listen}`;
          await launchCore(listen);
          await until(`Core with ${label}`, async () => (await fetch(base + '/healthz')).ok);
          return base;
        };
        const corrupt = await coldCore('an unsigned shared cache entry');
        if ((await fetch(corrupt + location, { headers })).status !== 503) {
          throw new Error('Cold Core accepted an unsigned signing-key record');
        }
        issuer.setAvailable(true);
        await until('issuer refresh after an unsigned cache entry', async () =>
          (await fetch(corrupt + location, { headers })).status === 200);
        run(['docker', 'stop', '-t', '3', dragonfly], {}, true);
        const offline = await coldCore('the shared cache offline');
        if ((await fetch(offline + location, { headers })).status !== 200) {
          throw new Error('Cold Core did not fall back to the issuer after Dragonfly stopped');
        }
        issuer.setAvailable(false);
        if ((await fetch(offline + location, { headers })).status !== 200) {
          throw new Error('Local JWKS did not cover a simultaneous cache and issuer outage');
        }
        log(`Dragonfly (${encrypted ? 'TLS' : 'loopback'}) verified: shared issuer keys, bounded TTL, record integrity, ACL isolation, expired token denial and fallback`);
      } finally {
        cache.close();
      }
    }

    async function kubernetesEvidence(providerPort: number) {
      const context = 'spitzli-dev';
      const kubeconfig = resolve('target/spitzli-dev/admin.kubeconfig');
      const kube = ['kubectl', '--kubeconfig', kubeconfig, '--context', context, '--request-timeout=8s'];
      const namespace = `spitzli-a-${suffix}`;
      const neighborNamespace = `spitzli-b-${suffix}`;
      const instance = 'local-kubernetes';
      const appRepo = `localhost:5000/spitzli-${suffix}`;
      const kubeApply = (objects: unknown[]) => {
        const fixture = resolve(dir, 'kube-fixture.json');
        writeFileSync(fixture, JSON.stringify({ apiVersion: 'v1', kind: 'List', items: objects }));
        run([...kube, 'apply', '-f', fixture]);
      };
      const clusterValue = (field: string) => run([...kube, 'config', 'view', '--raw', '--minify',
        '--flatten', '-o', `jsonpath={.clusters[0].cluster.${field}}`]);
      const apiServer = clusterValue('server');
      const nodeIp = run(['minikube', 'ip', '--profile', context]);
      if (apiServer !== `https://${nodeIp}:8443`) throw new Error('Expected the dedicated Minikube Docker API');
      const localTls = { ca: await Bun.file(cert).text() };
      const createdNamespaces: string[] = [];
      const registryPort = await port();
      const pushRepo = `localhost:${registryPort}/spitzli-${suffix}`;
      let privateGit: ReturnType<typeof privateGitFixture> | undefined;
      let routing: Awaited<ReturnType<typeof startDomainRoutingEvidence>> | undefined;
      try {
        for (const [ns, id] of [[namespace, project], [neighborNamespace, neighbor]] as const) {
          kubeApply([{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: ns,
            labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } }]);
          createdNamespaces.push(ns);
          kubeApply([
            { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'spitzli-project', namespace: ns },
              immutable: true, data: { project: id } },
            { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
              metadata: { name: 'deny-all', namespace: ns }, spec: { podSelector: {}, policyTypes: ['Ingress', 'Egress'] } },
            { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: { name: instance, namespace: ns },
              rules: [
                { apiGroups: [''], resources: ['configmaps'], resourceNames: ['spitzli-project'], verbs: ['get'] },
                { apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'create', 'update'] },
                { apiGroups: [''], resources: ['services'], verbs: ['get', 'create', 'delete'] },
                { apiGroups: ['apps'], resources: ['replicasets'], verbs: ['get'] },
                { apiGroups: [''], resources: ['pods'], verbs: ['get', 'list'] },
                { apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
              ] },
            { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name: instance, namespace: ns },
              subjects: [{ kind: 'ServiceAccount', name: instance, namespace }],
              roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: instance } },
          ]);
        }
        run([...kube, '-n', namespace, 'create', 'serviceaccount', instance]);
        if (mode === 'domain-routing') {
          const observerNamespace = `traefik-staging-${suffix}`;
          kubeApply([{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: observerNamespace,
            labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } }]);
          createdNamespaces.push(observerNamespace);
          routing = await startDomainRoutingEvidence({
            dir, namespace, neighborNamespace, observerNamespace, instance, kube,
            run, apply: kubeApply, launch, port, until,
            ...(embeddedHosting ? {} : { remoteProbe: { port: providerPort, token } }),
          });
        }
        const tokenForKube = run([...kube, '-n', namespace, 'create', 'token', instance, '--duration=10m']);
        const providerKubeconfig = resolve(dir, 'kube-provider.kubeconfig');
        writeFileSync(providerKubeconfig, JSON.stringify({
          apiVersion: 'v1', kind: 'Config', 'current-context': context,
          clusters: [{ name: context, cluster: { server: apiServer, 'certificate-authority-data': clusterValue('certificate-authority-data') } }],
          contexts: [{ name: context, context: { cluster: context, user: instance } }],
          users: [{ name: instance, user: { token: tokenForKube } }],
        }), { mode: 0o600 });
        const config = resolve(dir, 'kube-provider.yml');
        writeFileSync(config, JSON.stringify({
          instance, kubeconfig: providerKubeconfig, context, image_repository: appRepo,
          projects: { [project]: namespace, [neighbor]: neighborNamespace },
          ...(routing ? { domain_routes: routing.provider } : {}),
        }));

        await launch([...kube, '-n', 'kube-system', 'port-forward', 'service/registry',
          `${registryPort}:80`, '--address=127.0.0.1'], {});
        await until('Minikube registry forwarding', async () => (await fetch(`http://localhost:${registryPort}/v2/`)).ok);
        if (Bun.spawnSync(['docker', 'image', 'inspect', 'busybox:1.37.0'], { stderr: 'ignore' }).exitCode !== 0) {
          run(['docker', 'pull', 'busybox:1.37.0']);
        }
        const gitRepo = resolve(dir, 'git-app');
        mkdirSync(gitRepo);
        const git = ['git', '-C', gitRepo, '-c', 'user.name=Spitzli Sandbox', '-c', 'user.email=sandbox@example.invalid',
          '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];
        run([...git, 'init', '--quiet', '--initial-branch=main']);
        let baseImage = run(['docker', 'image', 'inspect', 'busybox:1.37.0', '--format', '{{index .RepoDigests 0}}']);
        if (baseImage.startsWith('busybox@')) baseImage = `docker.io/library/${baseImage}`;
        if (!/^docker\.io\/library\/busybox@sha256:[a-f0-9]{64}$/.test(baseImage)) {
          throw new Error('Expected a pinned BusyBox base image');
        }
        const dockerfile = resolve(gitRepo, 'Dockerfile');
        const index = resolve(gitRepo, 'index.html');
        const commit = (subject: string) => {
          run([...git, 'add', '--all']);
          run([...git, 'commit', '--quiet', '-m', subject]);
          return run([...git, 'rev-parse', 'HEAD']);
        };
        writeFileSync(resolve(gitRepo, 'ready'), 'ready');
        const commits = [];
        for (const [version, port] of [['v1', 8080], ['v2', 8081], ['v3', 8081], ['v4', 8081], ['v5', 8081]]) {
          const script = `httpd -f -p ${port} -h /www & web=$!; trap 'kill "$web"; exit 0' TERM;
            echo spitzli-kube-${version}; while :; do sleep 1; echo spitzli-kube-live; done`;
          writeFileSync(dockerfile, `FROM ${baseImage}\nCOPY index.html ready /www/\nCMD ${JSON.stringify(['sh', '-c', script])}\n`);
          writeFileSync(index, `spitzli-http-${version}`);
          commits.push(commit(`Serve ${version}`));
        }
        writeFileSync(dockerfile, `FROM ${baseImage}\nRUN exit 9\n`);
        const badCommit = commit('Fail during the build');
        writeFileSync(index, 'this uncommitted content must never be deployed');
        writeFileSync(resolve(gitRepo, '.git', 'info', 'attributes'), 'index.html export-ignore\n');

        const builder = resolve('target/debug/git-builder');
        const build = async (sha: string) => {
          const out = asRecord(JSON.parse(run([builder, gitRepo, sha, pushRepo])));
          if (out.commit !== sha || typeof out.image !== 'string' || !out.image.startsWith(`${pushRepo}@sha256:`)) {
            throw new Error('Git build did not return the requested commit and pushed image digest');
          }
          const digest = out.image.slice(pushRepo.length + 1);
          if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid Git build image digest');
          const manifest = await fetch(`http://localhost:${registryPort}/v2/spitzli-${suffix}/manifests/${digest}`, {
            method: 'HEAD', headers: { accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json' },
          });
          if (!manifest.ok || manifest.headers.get('docker-content-digest') !== digest
              || !manifest.headers.get('content-type')?.startsWith('application/vnd.oci.image.')) {
            throw new Error('Git build digest did not resolve to an OCI artifact in the registry');
          }
          return `${appRepo}@${digest}`;
        };
        const images = [];
        for (const sha of commits.slice(0, 2)) images.push(await build(sha));
        const [first, second] = images;
        const deployCommit = commits[2];
        const webhookCommit = commits[3];
        const gitlabCommit = commits[4];
        if (!first || !second || first === second || !deployCommit || !webhookCommit || !gitlabCommit) {
          throw new Error('Expected five distinct Git versions');
        }
        run([...git, 'clone', '--quiet', '--bare', gitRepo, resolve(dir, 'fixture.git')]);
        privateGit = privateGitFixture(dir, cert, key, resolve(dir, 'git-read-token'));
        privateGit.setCredentials(false);
        const gitCAFile = resolve(dir, 'git-ca.pem');
        writeFileSync(gitCAFile, localTls.ca);
        const buildConfig = resolve(dir, 'core-builds.yml');
        const webhookSecret = randomBytes(32).toString('hex');
        const webhookSecretFile = resolve(dir, 'github-hook-secret');
        writeFileSync(webhookSecretFile, webhookSecret, { mode: 0o600 });
        const repositoryId = 38191;
        const gitlabToken = randomBytes(32);
        const gitlabSecretFile = resolve(dir, 'gitlab-hook-secret');
        writeFileSync(gitlabSecretFile, `whsec_${gitlabToken.toString('base64')}`, { mode: 0o600 });
        const remote = { ...privateGit.remote, ca_file: gitCAFile };
        const writeBuildConfig = (app?: string, forge: 'github' | 'gitlab' = 'github') => writeFileSync(buildConfig, JSON.stringify({
          ...(routing ? { app_domains: { dns_resolver: routing.dns } } : {}),
          builds: { builder, projects: { [project]: { remote, allowed_ref: 'refs/heads/main',
            publish_repository: pushRepo, deploy_repository: appRepo, provider_instance: instance,
            ...(app ? { [`${forge}_webhook`]: { app, repository_id: repositoryId,
              secret_file: forge === 'github' ? webhookSecretFile : gitlabSecretFile } } : {}) } } },
        }));
        writeBuildConfig();

        const startProvider = () => launch([resolve('target/debug/kubernetes-provider')], {
          KUBE_PROVIDER_CONFIG: config, PROVIDER_LISTEN: `127.0.0.1:${providerPort}`, PROVIDER_TOKEN: token,
        });
        const provider = embeddedHosting ? undefined : await startProvider();
        if (provider) await until('Kubernetes provider listener', () => new Promise<boolean>(resolveReady => {
          const connection = createConnection({ host: '127.0.0.1', port: providerPort });
          connection.once('connect', () => { connection.destroy(); resolveReady(true); });
          connection.once('error', () => resolveReady(false));
        }));
        const providerBinding: Record<string, string> = embeddedHosting ? {
          CLOUD_EMBEDDED_KUBERNETES_CONFIG: config, CLOUD_PROVIDER_INSTANCE: instance,
        } : {
          CLOUD_PROVIDER_ENDPOINT: `http://127.0.0.1:${providerPort}`,
          PROVIDER_TOKEN: token, CLOUD_PROVIDER_INSTANCE: instance,
        };
        const startCore = () => launch([server, '--config', buildConfig, 'api'], {
          ...base, ...providerBinding, CLOUD_WORKER_DSN: '',
        });
        const startProvisioningWorker = () => launch([server, 'worker'], {
          ...providerBinding, CLOUD_WORKER_DSN: base.CLOUD_WORKER_DSN,
        });
        let core = await startCore();
        await ready();
        const provisioningWorker = await startProvisioningWorker();
        const api = (path: string, method = 'GET', body?: unknown, key?: string, generation?: number, other = false) =>
          fetch(publicOrigin + path, { method, tls: localTls, headers: {
            authorization: `Bearer ${other ? test.TEST_OTHER_TOKEN : test.TEST_TOKEN}`,
            ...(key ? { 'idempotency-key': key } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
            ...(generation ? { 'if-match': `"${generation}"` } : {}),
          }, body: body === undefined ? undefined : JSON.stringify(body) });
        async function accepted(reply: Response) {
          const location = reply.headers.get('location');
          if (reply.status !== 202 || !location) throw new Error(`Mutation not accepted (${reply.status}): ${await reply.text()}`);
          return { location, body: asRecord(await reply.json()) };
        }
        async function succeeded(location: string, other = false) {
          await until('Kubernetes operation', async () =>
            asRecord(await (await api(location, 'GET', undefined, undefined, undefined, other)).json()).state === 'OPERATION_STATE_SUCCEEDED');
        }
        function appId(receipt: Record<string, unknown>) {
          const id = asRecord(receipt.app).value;
          if (typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id)) throw new Error('Missing app Snowflake');
          return id;
        }
        const apps = `/v1/projects/${project}/apps`;
        const neighborApps = `/v1/projects/${neighbor}/apps`;
        // Keep Pods unschedulable through the worker and provider restarts.
        kubeApply([{ apiVersion: 'v1', kind: 'ResourceQuota', metadata: { name: 'hold-pods', namespace },
          spec: { hard: { pods: '0' } } }]);
        await until('synthetic quota admission', () =>
          run([...kube, '-n', namespace, 'get', 'resourcequota', 'hold-pods', '-o', 'jsonpath={.status.hard.pods}']) === '0');
        const input = { name: 'kube-evidence', image: first, replicas: 2,
          http: { port: 8080, readinessPath: '/ready' } };
        const created = await accepted(await api(apps, 'POST', input, 'kube-create'));
        const app = appId(created.body);
        const appPath = `${apps}/${app}`;
        const deploymentUid = () => run([...kube, '-n', namespace, 'get', 'deployment', `spitzli-${app}`,
          '--ignore-not-found', '-o', 'jsonpath={.metadata.uid}']);
        await until('in-flight Kubernetes Deployment', () => Boolean(deploymentUid()));
        const uid = deploymentUid();
        const state = asRecord(await (await api(created.location)).json()).state;
        if (state === 'OPERATION_STATE_SUCCEEDED') throw new Error('Expected to restart during provisioning');
        provisioningWorker.kill('SIGKILL');
        await provisioningWorker.exited;
        services.delete(provisioningWorker);
        const other = await accepted(await api(neighborApps, 'POST', { ...input, replicas: 1 }, 'kube-other', undefined, true));
        const otherApp = appId(other.body);
        const queued = await api(other.location, 'GET', undefined, undefined, undefined, true);
        if (queued.status !== 200 || asRecord(await queued.json()).state !== 'OPERATION_STATE_PENDING') {
          throw new Error('Expected the API to retain a pending operation while the worker is down');
        }
        await startProvisioningWorker();
        await succeeded(other.location, true);
        if (provider) {
          provider.kill();
          await provider.exited;
          services.delete(provider);
          await startProvider();
        }
        run([...kube, '-n', namespace, 'delete', 'resourcequota', 'hold-pods']);
        await succeeded(created.location);
        const adminSettings = { ...base, CLOUD_ADMIN_DSN: adminDsn };
        run([server, 'init-build-webhook', project, app], adminSettings);
        writeBuildConfig(app);
        core.kill();
        await core.exited;
        services.delete(core);
        core = await startCore();
        await ready();
        const serviceIp = () => run([...kube, '-n', namespace, 'get', 'service', `spitzli-${app}`,
          '-o', 'jsonpath={.spec.clusterIP}']);
        const originalIp = serviceIp();
        const reachesService = (version: string) => run(['docker', 'exec', context, 'curl', '-fsS',
          '--max-time', '2', `http://${originalIp}/`], {}, true) === `spitzli-http-${version}`;
        if (!/^[0-9.]+$/.test(originalIp) || run([...kube, '-n', namespace, 'get', 'service',
          `spitzli-${app}`, '-o', 'jsonpath={.spec.type}']) !== 'ClusterIP') {
          throw new Error('Expected an internal ClusterIP Service');
        }
        await until('first committed HTTP response through the Service', () => reachesService('v1'));
        if (routing) {
          await routing.exercise(api, { path: appPath, project, app },
            { path: `${neighborApps}/${otherApp}`, project: neighbor, app: otherApp },
            () => launch([server, '--config', buildConfig, 'domain-route-worker'], {
              ...providerBinding, CLOUD_WORKER_DSN: base.CLOUD_WORKER_DSN,
            }));
          log('HTTPS routing, live TLS rotation, restart, withdrawal and cross-workspace reassignment passed');
          return;
        }
        const buildPath = `${appPath}/builds`;
        const deniedBuild = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'private-denied', 1));
        if (deniedBuild.body.state !== 'BUILD_STATE_QUEUED') throw new Error('Expected a durable queued build before the worker starts');
        const replayBuild = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'private-denied', 1));
        if (replayBuild.location !== deniedBuild.location
            || (await api(deniedBuild.location, 'GET', undefined, undefined, undefined, true)).status !== 403
            || (await api(buildPath, 'POST', { commit: badCommit }, 'private-denied', 1)).status !== 409) {
          throw new Error('Build replay or project scope was invalid');
        }
        const startBuildWorker = () => launch([server, '--config', buildConfig, 'build-worker'], base);
        let buildWorker = await startBuildWorker();
        const failed = (build: { location: string }) => until('failed Git build with no deployment', async () => {
          const status = asRecord(await (await api(build.location)).json());
          return status.state === 'BUILD_STATE_FAILED'
            && asRecord(status.failure).code === 'FAILURE_CODE_PROVIDER_FAILED'
            && status.image === undefined && status.operation === undefined;
        });
        await failed(deniedBuild);
        if (privateGit.counts().denied === 0 || privateGit.counts().authenticated !== 0) {
          throw new Error('The private Git fixture did not reject the wrong token');
        }
        privateGit.setCredentials(true);
        const badCAKey = resolve(dir, 'unrelated-ca.key');
        run(['openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
          '-subj', '/CN=Unrelated Git test CA', '-keyout', badCAKey, '-out', gitCAFile], {}, true);
        const beforeWrongCA = privateGit.counts();
        const badCA = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'private-wrong-ca', 1));
        await failed(badCA);
        if (JSON.stringify(privateGit.counts()) !== JSON.stringify(beforeWrongCA)) {
          throw new Error('Git sent a request with an untrusted TLS certificate');
        }
        writeFileSync(gitCAFile, localTls.ca);
        privateGit.setRedirect(true);
        const redirectedBuild = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'private-redirect', 1));
        await failed(redirectedBuild);
        const redirected = privateGit.counts();
        if (redirected.authenticated === 0 || redirected.redirected !== 0) {
          throw new Error('The private Git fetch followed a redirect or did not use the rotated token');
        }
        privateGit.setRedirect(false);
        const failedBuild = await accepted(await api(buildPath, 'POST', { commit: badCommit }, 'bad-build', 1));
        await failed(failedBuild);
        if (privateGit.counts().authenticated <= redirected.authenticated) {
          throw new Error('The failing build did not fetch its private repository');
        }
        const afterFailure = asRecord(await (await api(appPath)).json());
        if (afterFailure.generation !== 1 || afterFailure.image !== first || !reachesService('v1')) {
          throw new Error('A failed Git build changed the running app');
        }
        const branchBuild = Bun.spawnSync([builder, gitRepo, 'HEAD', pushRepo], { env, stderr: 'ignore' });
        if (branchBuild.exitCode !== 1 || branchBuild.stdout.length !== 0) {
          throw new Error('Builder accepted a mutable Git reference');
        }
        const invalid = await api(apps, 'POST', { ...input, http: { port: 65536, readinessPath: '/ready' } }, 'invalid-port');
        if (invalid.status !== 400) throw new Error('Invalid HTTP port was accepted');
        const changed = await api(apps, 'POST', { ...input, http: { ...input.http, readinessPath: '/changed' } }, 'kube-create');
        if (changed.status !== 409) throw new Error('Changed HTTP intent replayed as identical');
        const negative = await accepted(await api(apps, 'POST', {
          ...input, name: 'kube-readiness-denied', replicas: 1, http: { ...input.http, readinessPath: '/missing' },
        }, 'bad-readiness'));
        const negativeApp = appId(negative.body);
        await until('started Pod with failed readiness', () => {
          const output = run([...kube, '-n', namespace, 'get', 'pod', '-l', `spitzli.cloud/app=${negativeApp}`, '-o', 'json']);
          const pods = asRecord(JSON.parse(output)).items;
          return Array.isArray(pods) && pods.some(pod => {
            const status = asRecord(asRecord(pod).status);
            return status.phase === 'Running' && Array.isArray(status.conditions)
              && status.conditions.some(condition => asRecord(condition).type === 'Ready' && asRecord(condition).status === 'False');
          });
        });
        if (asRecord(await (await api(negative.location)).json()).state === 'OPERATION_STATE_SUCCEEDED') {
          throw new Error('Failing HTTP probe allowed a Ready app');
        }
        // Shorten the Kubernetes controller deadline only for the negative fixture.
        run([...kube, '-n', namespace, 'patch', 'deployment', `spitzli-${negativeApp}`, '--type=merge',
          '-p', '{"spec":{"progressDeadlineSeconds":8}}']);

        const replay = await accepted(await api(apps, 'POST', input, 'kube-create'));
        const afterRestart = deploymentUid();
        if (!uid || uid !== afterRestart || JSON.stringify(replay) !== JSON.stringify(created)
            || (await api(`${neighborApps}/${otherApp}`)).status !== 403
            || (await api(`${appPath}/logs`)).status !== 403) {
          throw new Error('Kubernetes replay or tenant isolation failed');
        }
        if (run([...kube, '-n', neighborNamespace, 'get', 'deployment', `spitzli-${app}`, '--ignore-not-found'])) {
          throw new Error('Deployment unexpectedly exists in the wrong project namespace');
        }
        const grant = (enabled: boolean) => run(
          [server, enabled ? 'grant-app-logs' : 'revoke-app-logs', project, app, 'developer-a'],
          { ...base, CLOUD_ADMIN_DSN: adminDsn },
        );
        grant(true);
        if ((await api(`${appPath}/logs`, 'GET', undefined, undefined, undefined, true)).status !== 403) {
          throw new Error('Kubernetes log grant allowed the other project');
        }
        await until('authorized logs from two Pods', async () => {
          const reply = await api(`${appPath}/logs?tailLines=12`);
          if (!reply.ok) return false;
          const page = asRecord(await reply.json());
          const records = Array.isArray(page.records) ? page.records.map(asRecord) : [];
          return new Set(records.filter(line => line.channel === 'LOG_CHANNEL_COMBINED').map(line => line.source)).size === 2;
        });
        const { socket } = await openExtensionSocket({ origin: publicOrigin, ca: localTls.ca, token: test.TEST_TOKEN });
        const frame = async () => asRecord(JSON.parse(String((await socketEvent(socket, 'message')).data)));
        try {
          const ack = frame();
          socket.send(JSON.stringify({ id: 'kube-live', operation: 'apps.logs.v1.follow',
            input: { project: { value: project }, app: { value: app } } }));
          if ((await ack).type !== 'result') throw new Error('Kubernetes live logs did not open');
          let event = await frame();
          if (event.type !== 'event' || asRecord(event.event).message !== 'spitzli-kube-live') {
            throw new Error('Missing live Kubernetes log');
          }
          let next = frame();
          grant(false);
          for (let attempt = 0; attempt < 8; attempt++) {
            event = await next;
            if (event.type !== 'event' || attempt === 7) break;
            next = frame();
          }
          if (event.id !== 'kube-live' || event.type !== 'error'
              || asRecord(event.error).code !== 'FAILURE_CODE_FORBIDDEN') {
            throw new Error('Kubernetes log stream survived grant revocation');
          }
        } finally {
          socket.close();
        }
        const updated = await accepted(await api(appPath, 'PUT', { image: second, replicas: 1,
          http: { port: 8081, readinessPath: '/ready' } }, 'kube-update', 1));
        await succeeded(updated.location);
        const deployedImage = run([...kube, '-n', namespace, 'get', 'deployment', `spitzli-${app}`,
          '-o', 'jsonpath={.spec.template.spec.containers[0].image}']);
        if (deployedImage !== second || serviceIp() !== originalIp) {
          throw new Error('Kubernetes rollout did not keep the Service or deploy the requested image');
        }
        await until('updated HTTP response through the same Service', () => reachesService('v2'));
        const updatedApp = asRecord(await (await api(appPath)).json());
        if (asRecord(updatedApp.http).port !== 8081) throw new Error('HTTP settings were lost on readback');
        const unchanged = await accepted(await api(appPath, 'PUT', { image: second, replicas: 1 }, 'keep-http', 2));
        await succeeded(unchanged.location);
        const unchangedApp = asRecord(await (await api(appPath)).json());
        if (asRecord(unchangedApp.http).port !== 8081 || serviceIp() !== originalIp) {
          throw new Error('An existing client update without HTTP settings disabled the endpoint');
        }
        await until('HTTP response after an update from an existing client', () => reachesService('v2'));
        const pushBody = (commit: string, id = repositoryId, branch = 'refs/heads/main') =>
          JSON.stringify({ repository: { id }, ref: branch, after: commit, deleted: false });
        const hook = (body: string, delivery = randomUUID(), signedBody = body) => fetch(
          `${publicOrigin}/v1/webhooks/github/${project}`, { method: 'POST', tls: localTls,
            headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-github-delivery': delivery,
              'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(signedBody).digest('hex')}` },
            body,
          });
        const upcoming = pushBody(webhookCommit);
        const delivery = randomUUID();
        if ((await hook(upcoming, randomUUID(), upcoming + ' ')).status !== 401
            || (await hook(pushBody(webhookCommit, repositoryId + 1))).status !== 403
            || (await hook(pushBody(webhookCommit, repositoryId, 'refs/heads/other'))).status !== 204) {
          throw new Error('GitHub webhook admitted an invalid signature, repo or branch');
        }
        buildWorker.kill();
        await buildWorker.exited;
        services.delete(buildWorker);
        const queuedBuild = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'deploy-build', 3));
        if ((await hook(upcoming, delivery)).status !== 409) throw new Error('Busy app accepted a webhook');
        buildWorker = await startBuildWorker();
        let queuedOperation: string | undefined;
        let builtImage: string | undefined;
        await until('Git build deployment handoff', async () => {
          const status = asRecord(await (await api(queuedBuild.location)).json());
          if (status.state !== 'BUILD_STATE_DEPLOYMENT_QUEUED' || typeof status.image !== 'string') return false;
          const operation = asRecord(status.operation).value;
          if (typeof operation !== 'string' || !/^[1-9][0-9]{0,18}$/.test(operation)) return false;
          queuedOperation = operation;
          builtImage = status.image;
          return status.commit === deployCommit && builtImage.startsWith(`${appRepo}@sha256:`);
        });
        await succeeded(`/v1/projects/${project}/operations/${queuedOperation}`);
        await until('HTTP response from the durable Git deployment', () => reachesService('v3'));
        const builtApp = asRecord(await (await api(appPath)).json());
        if (builtApp.generation !== 4 || builtApp.image !== builtImage || asRecord(builtApp.http).port !== 8081) {
          throw new Error('The deployment did not retain the app settings and use the accepted build image');
        }
        const replayedDeploy = await accepted(await api(buildPath, 'POST', { commit: deployCommit }, 'deploy-build', 3));
        if (replayedDeploy.location !== queuedBuild.location || asRecord(replayedDeploy.body.operation).value !== queuedOperation) {
          throw new Error('Replayed build changed its deployment receipt');
        }
        const webhookBuildId = (sha: string, integration = 'github') => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
          `SELECT id FROM app_builds WHERE project=${project} AND app=${app}
            AND webhook_integration LIKE '${integration}' AND commit_hash='${sha}'`]);
        const old = await hook(pushBody(deployCommit));
        if (old.status !== 202) throw new Error('Expected a durable webhook build before checking the fetched head');
        const oldId = webhookBuildId(deployCommit);
        await until('reject superseded webhook commit', async () => {
          const status = asRecord(await (await api(`${buildPath}/${oldId}`)).json());
          return status.state === 'BUILD_STATE_FAILED' && asRecord(status.failure).code === 'FAILURE_CODE_STALE_GENERATION'
            && status.operation === undefined;
        });
        run(['git', '--git-dir', resolve(dir, 'fixture.git'), 'update-ref', 'refs/heads/main', webhookCommit]);
        const posted = await Promise.all([hook(upcoming, delivery), hook(upcoming, delivery)]);
        if (posted.some(reply => reply.status !== 202) || (await hook(upcoming)).status !== 204) {
          throw new Error('Webhook retry or duplicate-commit handling failed');
        }
        const webhookBuild = webhookBuildId(webhookCommit);
        if (!/^[1-9][0-9]{0,18}$/.test(webhookBuild)) throw new Error('Expected exactly one webhook build for the commit');
        if ((await hook(pushBody(deployCommit), delivery)).status !== 409) throw new Error('Webhook reused a delivery ID with different bytes');
        let webhookOperation: string | undefined;
        await until('webhook queues deployment', async () => {
          const status = asRecord(await (await api(`${buildPath}/${webhookBuild}`)).json());
          if (status.state !== 'BUILD_STATE_DEPLOYMENT_QUEUED') return false;
          const operation = asRecord(status.operation).value;
          if (typeof operation !== 'string') return false;
          webhookOperation = operation;
          return true;
        });
        await succeeded(`/v1/projects/${project}/operations/${webhookOperation}`);
        await until('HTTP response from GitHub-triggered build', () => reachesService('v4'));

        const logPath = `${buildPath}/${webhookBuild}/logs`;
        grant(true);
        if ((await api(logPath)).status !== 403) throw new Error('Runtime log grant exposed build logs');
        run([server, 'grant-build-logs', project, negativeApp, 'developer-a'], adminSettings);
        if ((await api(logPath)).status !== 403) throw new Error('Sibling app grant exposed build logs');
        run([server, 'grant-build-logs', project, app, 'developer-a'], adminSettings);
        const logResponse = await api(logPath);
        const logResult = asRecord(await logResponse.json());
        const requestId = logResult.requestId;
        if (logResponse.status !== 200 || logResponse.headers.get('cache-control') !== 'no-store'
            || logResult.finished !== true || typeof logResult.text !== 'string'
            || !logResult.text.includes('local Git build published') || logResult.text.includes(webhookSecret)
            || typeof requestId !== 'string' || !/^[0-9a-f]{32}$/.test(requestId)
            || (await api(logPath, 'GET', undefined, undefined, undefined, true)).status !== 403
            || (await api(`${neighborApps}/${otherApp}/builds/${webhookBuild}/logs`, 'GET', undefined, undefined, undefined, true)).status !== 403) {
          throw new Error('Build log delivery was unreadable or crossed an authorization boundary');
        }
        const audit = run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
          `SELECT count(*) FROM audit WHERE project=${project} AND build=${webhookBuild}
            AND request_id='${requestId}' AND action='builds.logs.read'`]);
        if (audit !== '1') throw new Error('Build log read was not audited');
        run([server, 'revoke-build-logs', project, app, 'developer-a'], adminSettings);
        if ((await api(logPath)).status !== 403) throw new Error('Revoked build log grant still works');
        writeBuildConfig(app, 'gitlab');
        for (const child of [core, buildWorker]) {
          child.kill();
          await child.exited;
          services.delete(child);
        }
        run(['git', '--git-dir', resolve(dir, 'fixture.git'), 'update-ref', 'refs/heads/main', gitlabCommit]);
        core = await startCore();
        await ready();
        buildWorker = await startBuildWorker();
        const projectUrl = remote.url.replace(/\.git$/, '');
        const gitlabBody = (url = projectUrl, repository = repositoryId, kind = 'push') => JSON.stringify({
          object_kind: kind, event_name: kind, project_id: repository,
          project: { id: repository, web_url: url },
          ref: 'refs/heads/main', after: gitlabCommit,
        });
        const gitlabDelivery = randomUUID();
        const gitlab = (body: string, id = randomUUID(), timestamp = Math.floor(Date.now() / 1000), signedId = id) => {
          const signature = createHmac('sha256', gitlabToken).update(`${signedId}.${timestamp}.${body}`).digest('base64');
          return fetch(`${publicOrigin}/v1/webhooks/gitlab/${project}`, { method: 'POST', tls: localTls,
            headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp),
              'webhook-signature': `v1,${Buffer.alloc(32).toString('base64')} v1,${signature}` }, body });
        };
        const now = Math.floor(Date.now() / 1000);
        const legacy = await fetch(`${publicOrigin}/v1/webhooks/gitlab/${project}`, { method: 'POST', tls: localTls,
          headers: { 'content-type': 'application/json', 'x-gitlab-token': 'legacy-test-only' }, body: gitlabBody() });
        if (legacy.status !== 401
            || (await gitlab(gitlabBody(), randomUUID(), now - 301)).status !== 401
            || (await gitlab(gitlabBody(), randomUUID(), now + 301)).status !== 401
            || (await gitlab(gitlabBody(), randomUUID(), now, randomUUID())).status !== 401
            || (await gitlab(gitlabBody('https://other.invalid/fixture'))).status !== 403
            || (await gitlab(gitlabBody(projectUrl + '-other'))).status !== 403
            || (await gitlab(gitlabBody(projectUrl, repositoryId + 1))).status !== 403
            || (await gitlab(gitlabBody(projectUrl, repositoryId, 'tag_push'))).status !== 204) {
          throw new Error('GitLab accepted untrusted signing metadata, repository or event');
        }
        const gitlabReplies = await Promise.all([gitlab(gitlabBody(), gitlabDelivery), gitlab(gitlabBody(), gitlabDelivery)]);
        if (gitlabReplies.some(reply => reply.status !== 202)
            || (await gitlab(gitlabBody(), gitlabDelivery, now + 1)).status !== 202
            || (await gitlab(gitlabBody())).status !== 204) {
          throw new Error('GitLab webhook replay made an unexpected result');
        }
        const gitlabBuild = webhookBuildId(gitlabCommit, 'gitlab-%');
        if (!/^[1-9][0-9]{0,18}$/.test(gitlabBuild)) throw new Error('Expected exactly one GitLab build');
        let gitlabOperation: string | undefined;
        await until('GitLab queues a deployment', async () => {
          const status = asRecord(await (await api(`${buildPath}/${gitlabBuild}`)).json());
          if (status.state !== 'BUILD_STATE_DEPLOYMENT_QUEUED') return false;
          const operation = asRecord(status.operation).value;
          if (typeof operation !== 'string') return false;
          gitlabOperation = operation;
          return true;
        });
        await succeeded(`/v1/projects/${project}/operations/${gitlabOperation}`);
        await until('HTTP response from GitLab-triggered build', () => reachesService('v5'));
        const deleted = await accepted(await api(appPath, 'DELETE', undefined, 'kube-delete', 6));
        await succeeded(deleted.location);
        const appPods = run([...kube, '-n', namespace, 'get', 'pods', '-l', `spitzli.cloud/app=${app}`, '-o', 'name']);
        const keptUid = run([...kube, '-n', namespace, 'get', 'deployment', `spitzli-${app}`, '-o', 'jsonpath={.metadata.uid}']);
        const removedService = run([...kube, '-n', namespace, 'get', 'service', `spitzli-${app}`, '--ignore-not-found']);
        if (appPods || removedService || keptUid !== uid) throw new Error('Kubernetes deletion left Pods or a Service, or lost its generation fence');
        await until('failed readiness operation after the Kubernetes deadline', async () => {
          const failed = asRecord(await (await api(negative.location)).json());
          return failed.state === 'OPERATION_STATE_FAILED' && asRecord(failed.failure).code === 'FAILURE_CODE_PROVIDER_FAILED';
        });
        const negativeDelete = await accepted(await api(`${apps}/${negativeApp}`, 'DELETE', undefined, 'delete-unready', 1));
        await succeeded(negativeDelete.location);
        log('independent provisioning worker recovery, private HTTPS Git authentication, token rotation, TLS and redirect denial, signed GitHub and GitLab deliveries, replay and origin rejection, independent build logs, Kubernetes lifecycle and private HTTP passed');
      } finally {
        routing?.cleanUp();
        await privateGit?.close();
        if (createdNamespaces.length) run([...kube, 'delete', 'namespace', ...createdNamespaces, '--wait=false', '--ignore-not-found']);
      }
    }

    async function dockerEvidence(providerPort: number) {
      const repository = 'registry:5000/spitzli-demo';
      const providerInstance = 'm4-docker';
      const socketDir = resolve(dir, 'engine');
      mkdirSync(socketDir);
      const socket = resolve(socketDir, 'docker.sock');
      const engine = ['docker', '--host', `unix://${socket}`];
      run(['docker', 'network', 'create', network]);
      networkCreated = true;
      run(['docker', 'run', '--detach', '--rm', '--name', registry, '--network', network,
        '--network-alias', 'registry', 'registry:2.8.3']);
      registryStarted = true;
      run(['docker', 'run', '--detach', '--privileged', '--name', daemon, '--network', network,
        '--tmpfs', '/run',
        '--mount', `type=bind,source=${socketDir},target=/sandbox`, 'docker:28.5.2-dind',
        'dockerd', '--host=unix:///sandbox/docker.sock', `--group=${process.getgid?.() ?? 1000}`,
        '--exec-root=/run/spitzli-docker', '--pidfile=/run/spitzli-docker.pid',
        '--storage-driver=vfs', '--bridge=none', '--iptables=false', '--ip6tables=false',
        '--insecure-registry=registry:5000']);
      daemonStarted = true;
      await until('isolated Docker daemon', () => Boolean(run([...engine, 'version', '--format', '{{.Server.Version}}'], {}, true)));

      if (Bun.spawnSync(['docker', 'image', 'inspect', 'busybox:1.37.0'], { stderr: 'ignore' }).exitCode !== 0) {
        run(['docker', 'pull', 'busybox:1.37.0']);
      }
      const seedArchive = resolve(dir, 'seed.tar');
      run(['docker', 'image', 'save', '--output', seedArchive, 'busybox:1.37.0']);
      run([...engine, 'image', 'load', '--input', seedArchive]);
      const seed = run([...engine, 'create', '--network', 'none', 'busybox:1.37.0']);
      const images: string[] = [];
      for (const version of ['v1', 'v2']) {
        const tag = `${repository}:${version}`;
        const script = `echo sandbox-stdout-${version}; echo sandbox-stderr >&2; head -c 2600 /dev/zero | tr '\\000' x; echo;
          trap 'echo sandbox-live' USR1; trap 'exit 0' TERM; while :; do sleep 1; done`;
        run([...engine, 'commit', '--change', `CMD ${JSON.stringify(['sh', '-c', script])}`, '--change', `LABEL demo.version=${version}`, seed, tag]);
        run([...engine, 'push', tag]);
        const digest = run([...engine, 'image', 'inspect', tag, '--format', '{{index .RepoDigests 0}}']);
        if (!digest.startsWith(`${repository}@sha256:`)
            || !/^[a-f0-9]{64}$/.test(digest.slice(`${repository}@sha256:`.length))) {
          throw new Error('Local registry did not provide a digest');
        }
        images.push(digest);
        run([...engine, 'image', 'rm', tag]);
      }
      run([...engine, 'container', 'rm', seed]);
      const [oldImage, newImage] = images;
      if (!oldImage || !newImage || oldImage === newImage) throw new Error('Expected two distinct OCI images');

      run([...engine, 'pull', oldImage]);
      const gatedSocket = resolve(dir, 'gated-docker.sock');
      let pullCount = 0;
      let releasePull: () => void = () => {};
      const gate = new Promise<void>(resolveGate => { releasePull = resolveGate; });
      const proxy = Bun.serve({
        unix: gatedSocket,
        async fetch(request, server) {
          const url = new URL(request.url);
          if (request.method === 'POST' && url.pathname.endsWith('/images/create')
              && url.searchParams.get('fromImage') === newImage) {
            pullCount++;
            server.timeout(request, 0);
            await gate;
          }
          if (url.pathname.endsWith('/logs')) server.timeout(request, 0);
          return fetch(`http://docker${url.pathname}${url.search}`, {
            unix: socket, method: request.method, headers: request.headers,
            body: request.body, redirect: 'error',
          });
        },
      });

      try {
        run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE docker_provider']);
        const journal = `${dbAuthority}/docker_provider`;
        const startProvider = () => launch([resolve('target/debug/docker-provider')], {
          DOCKER_PROVIDER_DSN: journal, DOCKER_PROVIDER_SOCKET: gatedSocket,
          DOCKER_PROVIDER_INSTANCE: providerInstance, DOCKER_IMAGE_REPOSITORY: repository,
          PROVIDER_LISTEN: `127.0.0.1:${providerPort}`, PROVIDER_TOKEN: token,
        });
        const stopProcess = async (child: Awaited<ReturnType<typeof launch>>) => {
          child.kill();
          await child.exited;
          services.delete(child);
        };
        const external = await startProvider();
        await until('Docker provider listener', () => new Promise<boolean>(resolveReady => {
          const connection = createConnection({ host: '127.0.0.1', port: providerPort });
          connection.once('connect', () => { connection.destroy(); resolveReady(true); });
          connection.once('error', () => resolveReady(false));
        }));
        await launch([server], {
          ...base, CLOUD_PROVIDER_ENDPOINT: `http://127.0.0.1:${providerPort}`, PROVIDER_TOKEN: token,
          CLOUD_PROVIDER_INSTANCE: providerInstance, CLOUD_PROVIDER_MAX_REPLICAS: '1',
        });
        await ready();
        const ca = await Bun.file(cert).text();
        const path = `/v1/projects/${project}/apps`;
        const request = (path: string, method: string, key: string, input?: unknown, generation?: number) =>
          fetch(publicOrigin + path, { method, tls: { ca }, headers: {
            authorization: `Bearer ${test.TEST_TOKEN}`, 'idempotency-key': key, 'content-type': 'application/json',
            ...(generation ? { 'if-match': `"${generation}"` } : {}),
          }, body: input === undefined ? undefined : JSON.stringify(input) });
        async function accepted(reply: Response) {
          const location = reply.headers.get('location');
          if (reply.status !== 202 || !location) throw new Error(`Mutation not accepted (${reply.status}): ${await reply.text()}`);
          return { location, body: asRecord(await reply.json()) };
        }
        async function succeeded(location: string) {
          await until('real Docker operation', async () => {
            const response = await request(location, 'GET', 'status');
            return asRecord(await response.json()).state === 'OPERATION_STATE_SUCCEEDED';
          });
        }
        if ((await request(path, 'POST', 'invalid', { name: 'docker-demo', image: oldImage, replicas: 2 })).status !== 400) {
          throw new Error('Docker admitted more than one replica');
        }
        if ((await request(path, 'POST', 'unsupported-http', {
          name: 'docker-http', image: oldImage, http: { port: 8080, readinessPath: '/ready' },
        })).status !== 503) {
          throw new Error('Docker offered an HTTP Service it cannot provision');
        }
        // Exercise pending changes at the provider journal boundary. The public API serializes them.
        const providerWrite = (sql: string) => run(
          ['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', journal, '-c', sql], { PGOPTIONS: '-c lock_timeout=2000' },
        );
        const providerState = (resource: number) => run(['psql', '-XAt', journal, '-c',
          `SELECT state FROM docker_allocations WHERE resource=${resource}`]);
        const byResource = (resource: string) => run([...engine, 'container', 'ls', '-aq', '--filter', `label=io.spitzli.app=${resource}`]);
        providerWrite(`INSERT INTO docker_allocations (resource,operation,generation,image,want_delete,state)
          VALUES (7,7,1,'${newImage}',false,5), (9,9,1,'${newImage}',false,5)`);
        await until('slow Docker pull', () => pullCount > 0);

        const payload = { name: 'docker-demo', image: oldImage };
        const created = await accepted(await request(path, 'POST', 'create-docker', payload));
        await succeeded(created.location);
        const app = asRecord(created.body.app).value;
        if (typeof app !== 'string' || !/^[1-9][0-9]{0,18}$/.test(app)) throw new Error('Missing app Snowflake');
        const appPath = `${path}/${app}`;
        const containers = () => run([...engine, 'container', 'ls', '-aq', '--filter', `label=io.spitzli.app=${app}`]);
        const first = containers();
        const actual = (format: string) => run([...engine, 'inspect', containers(), '--format', format]);
        if (!first || first.includes('\n') || actual('{{.State.Running}} {{.Config.Image}} {{.HostConfig.NetworkMode}} {{.HostConfig.Privileged}}') !== `true ${oldImage} none false`) {
          throw new Error('Expected exactly one running container at the original digest');
        }
        if (pullCount !== 1) throw new Error('Expected one in-flight pull for both pending allocations');
        providerWrite("UPDATE docker_allocations SET generation=2,operation=8,want_delete=true,image='',due=clock_timestamp() WHERE resource=7");
        providerWrite(`UPDATE docker_allocations SET generation=2,operation=10,image='${oldImage}',due=clock_timestamp() WHERE resource=9`);
        await until('delete and newer generation during slow pull', () => providerState(7) === '2' && providerState(9) === '1');
        const replacement = byResource('9');
        if (!replacement || byResource('7') || pullCount !== 1) throw new Error('Slow pull blocked a pending generation change');
        releasePull();
        await until('delayed image appears in Docker', () => Boolean(run([...engine, 'image', 'inspect', newImage, '--format', '{{.Id}}'], {}, true)));
        if (byResource('7') || byResource('9') !== replacement || providerState(7) !== '2' || providerState(9) !== '1') {
          throw new Error('Late pull changed a superseded allocation');
        }
        log('Docker pull isolation passed: cached app started, duplicate pull coalesced, delete and new generation survived late completion');
        const status = asRecord(await (await request(appPath, 'GET', 'observe')).json());
        if (status.state !== 'RESOURCE_STATE_READY' || status.observedGeneration !== 1) {
          throw new Error('Core did not observe the running container');
        }
        const logPath = `${appPath}/logs`;
        const logs = (path: string, credential = test.TEST_TOKEN) => fetch(publicOrigin + path, {
          tls: { ca }, headers: { authorization: `Bearer ${credential}` },
        });
        if ((await logs(logPath)).status !== 403) throw new Error('Deployer received logs before the grant');
        const setGrant = (enabled: boolean) => run(
          [server, enabled ? 'grant-app-logs' : 'revoke-app-logs', project, app, 'developer-a'],
          { ...base, CLOUD_ADMIN_DSN: adminDsn },
        );
        setGrant(true);
        setGrant(true);
        const createdSibling = await accepted(await request(path, 'POST', 'create-log-sibling', {
          name: 'docker-log-sibling', image: oldImage,
        }));
        await succeeded(createdSibling.location);
        const sibling = asRecord(createdSibling.body.app).value;
        if (typeof sibling !== 'string') throw new Error('Missing sibling app');
        if ((await logs(`${path}/${sibling}/logs`)).status !== 403
            || (await logs(logPath, test.TEST_OTHER_TOKEN)).status !== 403
            || (await logs(`/v1/projects/${neighbor}/apps/${app}/logs`)).status !== 403) {
          throw new Error('Workload log permission leaked beyond the exact app grant');
        }
        await until('Docker stderr log', async () => {
          const response = await logs(logPath);
          return response.ok && JSON.stringify(await response.json()).includes('sandbox-stderr');
        });
        const history = await logs(`${logPath}?tailLines=10`);
        const page = asRecord(await history.json());
        const records = Array.isArray(page.records) ? page.records.map(asRecord) : [];
        const requestId = page.requestId;
        if (history.status !== 200 || history.headers.get('cache-control') !== 'no-store'
            || page.generation !== 1 || typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)
            || page.truncated !== true
            || !records.some(record => record.channel === 'LOG_CHANNEL_STDOUT' && record.message === 'sandbox-stdout-v1')
            || !records.some(record => record.channel === 'LOG_CHANNEL_STDERR' && record.message === 'sandbox-stderr')
            || !records.some(record => record.truncated === true && typeof record.message === 'string' && record.message.length === 2048)) {
          throw new Error('Docker history lacked channel separation, correlation or truncation');
        }
        if ((await logs(`${logPath}?tailLines=101`)).status !== 400) throw new Error('History accepted an unbounded tail');
        const { socket: logSocket } = await openExtensionSocket({ origin: publicOrigin, ca, token: test.TEST_TOKEN });
        const logFrame = async () => asRecord(JSON.parse(String((await socketEvent(logSocket, 'message')).data)));
        const subscribe = (id: string, appId: string) => logSocket.send(JSON.stringify({
          id, operation: 'apps.logs.v1.follow', input: { project: { value: project }, app: { value: appId } },
        }));
        try {
          const denied = logFrame();
          subscribe('sibling-logs', sibling);
          const deniedFrame = await denied;
          if (deniedFrame.type !== 'error' || asRecord(deniedFrame.error).code !== 'FAILURE_CODE_FORBIDDEN') {
            throw new Error('WebSocket accepted a sibling without a grant');
          }
          const ack = logFrame();
          subscribe('live-logs', app);
          const start = await ack;
          if (start.type !== 'result') throw new Error(`Live logs did not open: ${JSON.stringify(start)}`);
          const sessionId = asRecord(start.result).requestId;
          if (typeof sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(sessionId)) throw new Error('Live logs did not open');
          // An idle live stream must outlast the normal provider request deadline.
          await Bun.sleep(6_500);
          const line = logFrame();
          // Signal the test process without setting Docker's manual-stop flag.
          run([...engine, 'exec', first, 'kill', '-USR1', '1']);
          const frame = await line;
          if (frame.id !== 'live-logs' || frame.requestId !== sessionId || asRecord(frame.event).message !== 'sandbox-live') {
            throw new Error('WebSocket did not receive the live Docker log');
          }
          const revoked = logFrame();
          setGrant(false);
          setGrant(false);
          const ended = await revoked;
          if (ended.id !== 'live-logs' || ended.requestId !== sessionId
              || ended.type !== 'error' || asRecord(ended.error).code !== 'FAILURE_CODE_FORBIDDEN') {
            throw new Error('Revocation did not terminate an idle log stream');
          }
          if ((await logs(logPath)).status !== 403) throw new Error('Revoked grant still allowed history');
          const evidence = run(['psql', '-XAt', adminDsn, '-c', `SELECT
            (SELECT count(*) FROM workload_log_access WHERE request_id IN ('${requestId}','${sessionId}'))
            || ':' || (SELECT string_agg(event, ',' ORDER BY time) FROM workload_log_grant_audit WHERE app=${app})`]);
          if (evidence !== '2:granted,revoked') throw new Error('Missing correlated workload log audit evidence');
        } finally {
          logSocket.close();
        }
        await succeeded((await accepted(await request(`${path}/${sibling}`, 'DELETE', 'delete-log-sibling', undefined, 1))).location);
        log('Docker workload logs passed: scoped history, capped records, live WSS, idle revocation, and correlated audit');
        await stopProcess(external);
        // Simulate a provider restart after Docker started the container but before journaling readiness.
        run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', journal, '-c',
          `UPDATE docker_allocations SET state=5,due=clock_timestamp() WHERE resource=${app}`]);
        await startProvider();
        await until('Docker provider recovery', () => run(['psql', '-XAt', journal, '-c',
          `SELECT state FROM docker_allocations WHERE resource=${app}`]) === '1');
        const replay = await accepted(await request(path, 'POST', 'create-docker', payload));
        if (JSON.stringify(replay) !== JSON.stringify(created) || containers() !== first) {
          throw new Error('Replayed create changed the receipt or Docker allocation');
        }

        const started = actual('{{.State.StartedAt}}');
        await until('Docker restart policy activation', () => Date.now() >= Date.parse(started) + 10_000);
        run(['docker', 'restart', '-t', '15', daemon]);
        await until('same container running after daemon restart', () => containers() === first
          && actual('{{.State.Running}}') === 'true' && actual('{{.State.StartedAt}}') !== started);

        const updated = await accepted(await request(appPath, 'PUT', 'docker-update', { image: newImage, replicas: 1 }, 1));
        await succeeded(updated.location);
        const second = containers();
        if (!second || second.includes('\n') || second === first
            || actual('{{.State.Running}} {{.Config.Image}} {{index .Config.Labels "io.spitzli.generation"}}') !== `true ${newImage} 2`) {
          throw new Error('Expected one running replacement container at generation 2');
        }
        const deleted = await accepted(await request(appPath, 'DELETE', 'docker-delete', undefined, 2));
        await succeeded(deleted.location);
        if (containers()) throw new Error('Docker allocation remains after deletion');
        const removed = asRecord(await (await request(appPath, 'GET', 'observe-deletion')).json());
        if (removed.state !== 'RESOURCE_STATE_DELETED') throw new Error('Core did not observe Docker deletion');
        const reserved = run(['psql', '-XAt', adminDsn, '-c', `SELECT reserved FROM projects WHERE id=${project}`]);
        if (reserved !== '0') throw new Error('Docker deletion did not release quota');
        log('real Docker lifecycle passed: create, observe, replay after provider restart, resume after daemon restart, replace image, delete and release quota');
      } finally {
        releasePull();
        await proxy.stop(true);
      }
    }
  }

  async function zitadelEvidence(sourceIssuer: ReturnType<typeof startIssuer>) {
    const zitadelPort = await port();
    const issuer = `http://127.0.0.1:${zitadelPort}`;
    const loginPort = mode === 'demo-console' ? await port() : undefined;
    const smtpTls = loginPort === undefined ? undefined : {
      certificateFile: resolve(dir, 'smtp-relay.crt'), keyFile: resolve(dir, 'smtp-relay.key'),
    };
    if (smtpTls) run(['openssl','req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN=core-mail',
      '-addext','subjectAltName=DNS:core-mail','-keyout', smtpTls.keyFile, '-out', smtpTls.certificateFile], {}, true);
    const patPath = resolve(dir, 'setup.pat');
    const hosts = resolve(dir, 'zitadel-hosts');
    writeFileSync(hosts, '127.0.0.1 localhost\n');
    const subnet = env.SPITZLI_SANDBOX_ZITADEL_SUBNET;
    run(['docker', 'network', 'create', ...(subnet ? ['--subnet', subnet] : []), network]);
    networkCreated = true;
    run(['docker', 'network', 'connect', '--alias', 'database', network, pg]);
    run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE zitadel']);
    const config = {
      ZITADEL_MASTERKEY: randomBytes(16).toString('hex'),
      ...(smtpTls ? { SSL_CERT_FILE: '/sandbox/smtp-relay.crt' } : {}),
      ZITADEL_DATABASE_POSTGRES_DSN: `postgresql://postgres:${password}@database:5432/zitadel?sslmode=disable`,
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_USERNAME: 'sandbox-admin',
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_NAME: 'Local test bootstrap',
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_PAT_EXPIRATIONDATE: new Date(Date.now() + 86400000).toISOString(),
      ZITADEL_FIRSTINSTANCE_PATPATH: '/sandbox/setup.pat',
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD: `Z!${randomBytes(16).toString('hex')}`,
      ...(mode === 'identity-zitadel' ? { ZITADEL_DEFAULTINSTANCE_DOMAINPOLICY_SMTPSENDERADDRESSMATCHESINSTANCEDOMAIN: 'false' } : {}),
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED: 'false',
      ...(loginPort === undefined ? {} : {
        ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI: `http://localhost:${loginPort}/ui/v2/login/`,
        ZITADEL_DEFAULTINSTANCE_LOGINPOLICY_ALLOWREGISTER: 'true',
        ZITADEL_DEFAULTINSTANCE_DOMAINPOLICY_SMTPSENDERADDRESSMATCHESINSTANCEDOMAIN: 'false',
      }),
    };
    run(['docker', 'run', '--detach', ...(mode === 'identity-zitadel' ? [] : ['--rm']), '--name', zitadel, '--network', network, '-p', `127.0.0.1:${zitadelPort}:8080`, '--user', String(process.getuid?.() ?? 1000),
      '--mount', `type=bind,source=${dir},target=/sandbox`,
      '--mount', `type=bind,source=${hosts},target=/etc/hosts,readonly`, ...Object.keys(config).flatMap(name => ['-e', name]),
      env.SPITZLI_MCP_LOGIN_SERVER || loginPort !== undefined || mode === 'identity-zitadel' ? 'ghcr.io/zitadel/zitadel:v4.21.0' : 'ghcr.io/zitadel/zitadel:v4.15.0',
      'start-from-init', '--init-projections', '--masterkeyFromEnv', '--tlsMode', 'disabled',
      '--externalDomain', '127.0.0.1', '--externalPort', String(zitadelPort), '--port', '8080',
    ], config);
    zitadelStarted = true;
    await until('Zitadel', async () => (await fetch(`${issuer}/.well-known/openid-configuration`)).ok
      && await Bun.file(patPath).exists());
    const credential = (await Bun.file(patPath).text()).trim();

    async function field(response: Response, property: string) {
      if (!response.ok) {
        const payload: unknown = await response.clone().json().catch(() => undefined);
        const message: unknown = payload && Object.getOwnPropertyDescriptor(payload, 'message')?.value;
        throw new Error(`Zitadel returned HTTP ${response.status} for ${new URL(response.url).pathname}${typeof message === 'string' ? `: ${message}` : ''}`);
      }
      const body: unknown = await response.json();
      if (typeof body !== 'object' || body === null) throw new Error('Invalid Zitadel response');
      const value: unknown = Object.getOwnPropertyDescriptor(body, property)?.value;
      if (typeof value !== 'string') throw new Error(`Zitadel response missing ${property}`);
      return value;
    }
    function admin(path: string, method: string, input?: unknown) {
      return fetch(issuer + path, { method, headers: {
        authorization: `Bearer ${credential}`, 'content-type': 'application/json',
      }, body: JSON.stringify(input) });
    }
    await until('Zitadel management gateway', async () => {
      const probe = await admin('/management/v1/projects/_search', 'POST', {});
      if (probe.status === 503) return false;
      if (!probe.ok) throw new Error(`Zitadel management probe returned ${probe.status}`);
      return true;
    });
    if (loginPort !== undefined) {
      const { startConsoleDemo } = await import('./console-demo');
      const demo = await startConsoleDemo({
        dir, network, suffix, issuer, loginPort, server, coreEnv: base, env, adminDsn,
        launch: (command, extra) => {
          const child = Bun.spawn(command, { env: { ...env, ...extra }, stdout: "inherit", stderr: "inherit" });
          services.add(child);
          return Promise.resolve(child);
        },
        run, port, until, admin, field, smtpTls: smtpTls!,
      });
      stopDemo = demo.stop;
      log(`Registration demo: ${demo.origin}/`);
      log(`Local test mailbox: ${demo.mailbox}/`);
      if (process.argv.includes('--test-email')) {
        const { consoleMailEvidence } = await import('./console-mail-evidence');
        await consoleMailEvidence(demo.origin, demo.mailbox);
        log('Zitadel verification delivered through Core and Mailpit');
        return;
      }
      await new Promise<void>(() => {});
      return;
    }
    if (mode === 'identity-zitadel') {
      const mailbox = `spitzli-identity-mail-${suffix}`;
      run(['docker', 'run', '--detach', '--rm', '--name', mailbox, '--network', network,
        '--network-alias', 'identity-mail', '-p', '127.0.0.1::8025', 'axllent/mailpit:v1.27.11']);
      stopDemo = () => { run(['docker', 'stop', '-t', '1', mailbox], {}, true); return Promise.resolve(); };
      const mailboxOrigin = `http://${run(['docker', 'port', mailbox, '8025/tcp'])}`;
      await until('identity test mailbox', async () => (await fetch(mailboxOrigin + '/api/v1/messages')).ok);
      const smtp = await field(await admin('/admin/v1/email/smtp', 'POST', {
        description: 'Disposable invitation mailbox',
        senderAddress: 'pachtify@example.test', senderName: 'Pachtify test',
        host: 'identity-mail:1025', tls: false,
      }), 'id');
      if (!(await admin(`/admin/v1/email/${smtp}/_activate`, 'POST', {})).ok) {
        throw new Error('Zitadel could not activate the identity test mailbox');
      }
      const account = await field(await admin('/v2/users/human', 'POST', {
        username: 'identity-fixture', profile: { givenName: 'Identity', familyName: 'Fixture' },
        email: { email: 'identity-fixture@example.invalid', isVerified: true },
        password: { password: `Z!${randomBytes(16).toString('hex')}`, changeRequired: false },
      }), 'userId');
      const body = await (await admin(`/v2/users/${account}`, 'GET')).json() as {
        user?: { details?: { resourceOwner?: string } };
      };
      const home = body.user?.details?.resourceOwner;
      if (!home) throw new Error('Disposable identity fixture organization missing');
      const privatePat = resolve(dir, 'identity-fixture.token');
      writeFileSync(privatePat, credential, { mode: 0o600 });
      const test = Bun.spawn(['cargo', 'test', '--locked', '-p', 'zitadel-identity-provider', '--test', 'zitadel', '--', '--ignored'], {
        env: {
          ...env,
          SPITZLI_IDENTITY_FIXTURE_ORIGIN: issuer, SPITZLI_IDENTITY_FIXTURE_ACCOUNT: account,
          SPITZLI_IDENTITY_FIXTURE_HOME: home, SPITZLI_IDENTITY_FIXTURE_TOKEN_FILE: privatePat,
          SPITZLI_IDENTITY_FIXTURE_MAILBOX: mailboxOrigin,
        },
        stdout: 'inherit', stderr: 'inherit',
      });
      services.add(test);
      if (await test.exited !== 0) throw new Error('Real Zitadel provider tests failed');
      return;
    }
    const audience = await field(await admin('/management/v1/projects', 'POST', { name: 'Cloud API' }), 'id');
    const delegateAudience = await field(await admin('/management/v1/projects', 'POST', { name: 'Cloud MCP' }), 'id');

    async function account(name: string) {
      const subject = await field(await admin('/management/v1/users/machine', 'POST', {
        userName: name, name, accessTokenType: 'ACCESS_TOKEN_TYPE_JWT',
      }), 'userId');
      const reply = await admin(`/management/v1/users/${subject}/secret`, 'PUT', {});
      const clientId = await field(reply.clone(), 'clientId');
      const secret = await field(reply, 'clientSecret');
      const basic = Buffer.from(`${clientId}:${secret}`).toString('base64');
      async function token(audience: string, extra = '') {
        return field(await fetch(issuer + '/oauth/v2/token', {
          method: 'POST',
          headers: { authorization: `Basic ${basic}` },
          body: new URLSearchParams({ grant_type: 'client_credentials',
            scope: `openid urn:zitadel:iam:org:project:id:${audience}:aud ${extra}`.trim(),
          }),
        }), 'access_token');
      }
      return { subject, token };
    }
    const [alice, bob] = await Promise.all([account('sandbox-alice'), account('sandbox-bob')]);
    const humanLogin = 'sandbox-human@example.invalid';
    const humanPassword = `Z!${randomBytes(16).toString('hex')}`;
    const humanSubject = await field(await admin('/v2/users/human', 'POST', {
      username: 'sandbox-human', profile: { givenName: 'Sandbox', familyName: 'Reader' },
      email: { email: humanLogin, isVerified: true },
      password: { password: humanPassword, changeRequired: false },
    }), 'userId');
    const action = await field(await admin('/management/v1/actions', 'POST', {
      name: 'sandboxDelegate',
      script: `function sandboxDelegate(ctx, api) {
        if (ctx.v1.getUser().id === ${JSON.stringify(alice.subject)}) api.v1.claims.setClaim("scope", "apps.read");
      }`,
      timeout: '2s',
      allowedToFail: false,
    }), 'id');
    const trigger = await admin('/management/v1/flows/2/trigger/5', 'POST', { actionIds: [action] });
    if (!trigger.ok) throw new Error(`Failed to register sandbox token action (${trigger.status})`);
    const settings = { ...base, CLOUD_ISSUER: issuer, CLOUD_API_AUDIENCE: audience, CLOUD_MCP_AUDIENCE: delegateAudience };
    const fixtures = { FIXTURE_DSN: `${dbAuthority}/fixture` };
    const sourceSubject = 'portable-source';
    const adminSettings = { ...settings, CLOUD_ADMIN_DSN: adminDsn };
    const project = run([server, 'bootstrap', sourceSubject, '5'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
    const neighbor = run([server, 'bootstrap', bob.subject, '5'], adminSettings);
    const extensionScope = 'example.projectstatus.v1.status.read';
    const extensionConfig = resolve(dir, 'zitadel-extension.yml');
    const extensionManifest = resolve(dir, 'zitadel-extension-manifest.yml');
    const extensionToken = randomBytes(32).toString('hex');
    writeFileSync(extensionManifest, `${await Bun.file('examples/m5-project-status/manifest.yml').text()}private: true\n`);
    writeFileSync(resolve(dir, 'zitadel-extension.token'), extensionToken, { mode: 0o600 });
    writeFileSync(extensionConfig, JSON.stringify({ extension: {
      manifest: extensionManifest, descriptors: resolve('target/m5-project-status.bin'),
      provider_endpoint: `http://127.0.0.1:${remote}`, provider_token_file: 'zitadel-extension.token',
    } }));
    const extensionAdmin = (...args: string[]) => run([server, '--config', extensionConfig, 'extension', ...args], adminSettings);
    extensionAdmin('install');
    extensionAdmin('enable-provider');
    const extensionProvider = Bun.spawn([resolve('target/debug/m5-project-status-provider')], {
      env: { ...env, PROVIDER_LISTEN: `127.0.0.1:${remote}`, PROVIDER_TOKEN: extensionToken },
      stdout: 'ignore', stderr: 'pipe',
    });
    services.add(extensionProvider);
    const providerLogs = new Response(extensionProvider.stderr).text();
    const startCore = (configuration: typeof base) => {
      const child = Bun.spawn([server], { env: { ...env, ...configuration, ...fixtures }, stdout: 'inherit', stderr: 'inherit' });
      services.add(child);
      return child;
    };
    await Bun.file(trust).text().then(async ca => {
      const path = `${publicOrigin}/v1/projects/${project}/apps`;
      const tls = { ca };
      const ready = async (label: string) => until(label, async () => (await fetch(`${publicOrigin}/healthz`, { tls })).ok);
      async function attempt(token: string, key: string, target = path) {
        return fetch(target, { method: 'POST', tls, headers: {
          authorization: `Bearer ${token}`, 'idempotency-key': key, 'content-type': 'application/json',
        }, body: JSON.stringify({ name: 'zitadel-demo', image: `registry.example/test@sha256:${'a'.repeat(64)}` }) });
      }

      const originalCore = startCore(base);
      await ready('Cloud API with source issuer');
      const originalToken = sourceIssuer.token(sourceSubject, apiAudience);
      const sourceResponse = await attempt(originalToken, 'portable-create');
      const location = sourceResponse.headers.get('location');
      if (sourceResponse.status !== 202 || !location) throw new Error('Source issuer could not create an app');
      const originalReceipt = asRecord(await sourceResponse.json());
      const app = asRecord(originalReceipt.app).value;
      if (typeof app !== 'string' || !/^[1-9][0-9]{0,18}$/.test(app)) throw new Error('Invalid portable app ID');
      const readWith = (token: string, resource: string) => fetch(resource, { tls, headers: { authorization: `Bearer ${token}` } });
      await until('source issuer app succeeded', async () => asRecord(
        await (await readWith(originalToken, publicOrigin + location)).json(),
      ).state === 'OPERATION_STATE_SUCCEEDED');
      originalCore.kill();
      await originalCore.exited;
      services.delete(originalCore);

      const localCore = Bun.spawn([server, '--config', extensionConfig], {
        env: { ...env, ...settings, ...fixtures }, stdout: 'ignore', stderr: 'pipe',
      });
      services.add(localCore);
      const coreLogs = new Response(localCore.stderr).text();
      await ready('Cloud API with Zitadel');
      const [a, b, wrong, dualAudience] = await Promise.all([
        alice.token(audience), bob.token(audience), alice.token(delegateAudience, 'apps.read'),
        alice.token(audience, `urn:zitadel:iam:org:project:id:${delegateAudience}:aud`),
      ]);
      if ((await readWith(a, `${path}/${app}`)).status !== 403
          || (await readWith(originalToken, `${path}/${app}`)).status !== 401) {
        throw new Error('Issuer cutover granted access without an explicit binding');
      }
      const link = (target: string) => [server, 'link-identity', sourceIssuer.origin, sourceSubject, issuer, target];
      const conflict = Bun.spawnSync(link(bob.subject), { env: { ...env, ...adminSettings } });
      if (conflict.exitCode === 0 || !conflict.stderr.toString().includes('belongs to another Cloud principal')) {
        throw new Error('Identity link failed to protect an already bound target');
      }
      const principal = run(link(alice.subject), adminSettings);
      if (!/^[1-9][0-9]{0,18}$/.test(principal) || run(link(alice.subject), adminSettings) !== principal) {
        throw new Error('Identity link replay changed the principal');
      }
      const migrated = await readWith(a, `${path}/${app}`);
      const sameOrder = await attempt(a, 'portable-create');
      if (migrated.status !== 200 || sameOrder.status !== 202
          || sameOrder.headers.get('location') !== location
          || JSON.stringify(asRecord(await sameOrder.json())) !== JSON.stringify(originalReceipt)) {
        throw new Error('Issuer cutover changed access or the original receipt');
      }
      const audit = (statement: string) => run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
      if (audit(`SELECT count(*) FROM identity_link_audit WHERE principal=${principal} AND database_operator=session_user`) !== '1') {
        throw new Error('Identity link did not persist one audited mapping');
      }
      if (!/^[1-9][0-9]{0,18}$/.test(project) ||
          audit(`SELECT count(*) FROM audit WHERE project=${project} AND actor=${principal} AND action='apps.create'`) !== '1') {
        throw new Error('Issuer cutover changed the original audit identity');
      }
      log('identity portability verified: explicit audited link to Zitadel, same app and receipt, original audit identity preserved');

      const allowed = await attempt(a, 'allowed');
      const denied = await attempt(b, 'denied');
      const allowedB = await attempt(b, 'allowed', `${publicOrigin}/v1/projects/${neighbor}/apps`);
      const wrongAudience = await attempt(wrong, 'bad-audience');
      if (allowed.status !== 202 || denied.status !== 403 || allowedB.status !== 202 || wrongAudience.status !== 401) {
        throw new Error(`Unexpected Zitadel checks: ${allowed.status}/${denied.status}/${allowedB.status}/${wrongAudience.status}`);
      }
      const dualPayload = dualAudience.split('.')[1];
      if (!dualPayload) throw new Error('Zitadel did not issue a JWT for the audience isolation check');
      const dualAudiences = asRecord(JSON.parse(Buffer.from(dualPayload, 'base64url').toString('utf8'))).aud;
      if (!Array.isArray(dualAudiences) || !dualAudiences.includes(audience) || !dualAudiences.includes(delegateAudience)) {
        throw new Error('Zitadel did not issue both requested audiences');
      }
      const dualMcp = await fetch(`${publicOrigin}/mcp`, { method: 'POST', tls, headers: { authorization: `Bearer ${dualAudience}` } });
      if ((await attempt(dualAudience, 'dual-audience')).status !== 401 || dualMcp.status !== 401) {
        throw new Error('Both API and MCP audiences in one token were accepted');
      }
      log('Zitadel-issued JWTs verified: two tenants admitted in own project, cross-tenant deny, wrong-audience deny');
      const payload = wrong.split('.')[1];
      if (!payload) throw new Error('Zitadel did not issue a JWT');
      const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const scope: unknown = claims && Object.getOwnPropertyDescriptor(claims, 'scope')?.value;
      if (typeof scope !== 'string' || !scope.split(' ').includes('apps.read')) {
        throw new Error('Zitadel did not assert the configured delegation scope');
      }
      const mcp = async (token: string, method: string, params: Record<string, unknown>, name?: string) => {
        const response = await fetch(`${publicOrigin}/mcp`, { method: 'POST', tls: { ca }, headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
          ...(name ? { 'mcp-name': name } : {}),
        }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: rpcMeta } }) });
        return asRecord(asRecord(await response.json()).result);
      };
      const catalog = await mcp(wrong, 'tools/list', {});
      if (!Array.isArray(catalog.tools) || catalog.tools.length !== 4) throw new Error('Unexpected delegated tool catalog');
      const original = asRecord(await allowed.json());
      const read = await mcp(wrong, 'tools/call', { name: 'operations_v1_get', arguments: {
        project: { value: project }, operation: original.operation,
      } }, 'operations_v1_get');
      if (!read.structuredContent || read.isError) throw new Error('Delegated operation read failed');
      const tryWrite = (token: string) => mcp(token, 'tools/call', { name: 'apps_v1_create', arguments: {
        project: { value: project }, idempotencyKey: 'denied-by-delegation',
        name: 'must-deny', image: `registry.example/test@sha256:${'a'.repeat(64)}`,
      } }, 'apps_v1_create');
      const forbidden = (result: Record<string, unknown>) => result.isError === true
        && asRecord(asRecord(result.structuredContent).error).code === 'FAILURE_CODE_FORBIDDEN';
      if (!forbidden(await tryWrite(wrong))) throw new Error('Read-only delegation permitted a write');
      log('Zitadel-issued MCP token verified: scoped discovery, delegated read and write denied');

      const challenge = await fetch(`${publicOrigin}/mcp`, { method: 'POST', tls });
      const metadataUrl = challenge.headers.get('www-authenticate')?.match(/^Bearer resource_metadata="([^"]+)"$/)?.[1];
      if (challenge.status !== 401 || metadataUrl !== `${publicOrigin}/.well-known/oauth-protected-resource/mcp`) {
        throw new Error('MCP did not advertise its protected-resource metadata');
      }
      const discovery = asRecord(await (await fetch(metadataUrl, { tls })).json());
      if (discovery.resource !== `${publicOrigin}/mcp` || JSON.stringify(discovery.authorization_servers) !== JSON.stringify([issuer])) {
        throw new Error('MCP advertised unexpected OAuth resource metadata');
      }
      const { zitadelPkce } = await import('./zitadel-pkce');
      const { readScope } = await import('./zitadel-consent');
      const actions = [readScope, extensionScope];
      for (const roleKey of actions) {
        const role = await admin(`/management/v1/projects/${delegateAudience}/roles`, 'POST', { roleKey, displayName: roleKey });
        if (!role.ok) throw new Error(`Could not register the Zitadel scope (${role.status})`);
      }
      const loginSubject = await field(await admin('/management/v1/users/machine', 'POST', {
        userName: 'sandbox-login', name: 'Sandbox consent login',
      }), 'userId');
      const loginRole = await admin('/admin/v1/members', 'POST', { userId: loginSubject, roles: ['IAM_LOGIN_CLIENT'] });
      if (!loginRole.ok) throw new Error(`Could not assign the Zitadel login role (${loginRole.status})`);
      const loginCredential = await field(await admin(`/v2/users/${loginSubject}/pats`, 'POST', {
        expirationDate: new Date(Date.now() + 600_000).toISOString(),
      }), 'token');
      if (env.SPITZLI_MCP_LOGIN_SERVER) {
        const trustedLoginHost = await admin('/admin/v1/trusted_domains', 'POST', { domain: 'localhost' });
        if (!trustedLoginHost.ok) throw new Error(`Could not trust the disposable login host (${trustedLoginHost.status})`);
        run(['docker', 'run', '--detach', '--name', dragonfly, '-e', 'DFLY_requirepass',
          '-p', '127.0.0.1::6379', 'docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.2',
          '--proactor_threads=1', '--maxmemory=300mb', '--dbfilename='], { DFLY_requirepass: password });
        dragonflyStarted = true;
        const store = new URL(`redis://${run(['docker', 'port', dragonfly, '6379/tcp'])}/0`);
        store.password = password;
        const storeUrlFile = resolve(dir, 'mcp-consent-store-url');
        writeFileSync(storeUrlFile, store.href, { mode: 0o600 });
        const innerPorts = await Promise.all([port(), port()]);
        let nextDecisionReplica = 0;
        const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('MCP callback') });
        const redirectUri = new URL('/callback', listener.url).href;
        const loginEdge = Bun.serve({
          hostname: '127.0.0.1', port: 0,
          async fetch(request, edge) {
            const url = new URL(request.url);
            const headers = new Headers(request.headers);
            const publicHost = `localhost:${edge.port}`;
            headers.set('accept-encoding', 'identity');
            headers.set('x-zitadel-instance-host', new URL(issuer).host);
            headers.set('x-zitadel-public-host', publicHost);
            headers.set('x-forwarded-host', publicHost);
            headers.set('x-forwarded-proto', 'http');
            const replica = url.pathname.endsWith('/mcp-consent/decision') ? nextDecisionReplica++ % innerPorts.length : 0;
            try {
              const response = await fetch(`http://127.0.0.1:${innerPorts[replica]}${url.pathname}${url.search}`, {
                method: request.method, headers, body: request.body, redirect: 'manual',
              });
              const responseHeaders = new Headers(response.headers);
              responseHeaders.set('x-test-login-replica', String(replica));
              return new Response(response.body, { status: response.status, headers: responseHeaders });
            } catch {
              return new Response(null, { status: 502 });
            }
          },
        });
        try {
          const loginOrigin = `http://localhost:${loginEdge.port}`;
          const pilotAudience = await field(await admin('/management/v1/projects', 'POST', { name: 'Branded MCP resource' }), 'id');
          for (const roleKey of ['apps.read', 'apps.create']) {
            const pilotRole = await admin(`/management/v1/projects/${pilotAudience}/roles`, 'POST', { roleKey, displayName: roleKey });
            if (!pilotRole.ok) throw new Error(`Could not register the branded MCP test role (${pilotRole.status})`);
          }
          const register = async (resource: string, name: string) => field(await admin(`/management/v1/projects/${resource}/apps/oidc`, 'POST', {
            name, appType: 'OIDC_APP_TYPE_NATIVE', authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
            redirectUris: [redirectUri], responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
            grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'], accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
            devMode: true, skipNativeAppSuccessPage: true,
            loginVersion: { loginV2: { baseUri: `${loginOrigin}/ui/v2/login/` } },
          }), 'clientId');
          const pilotId = await register(pilotAudience, 'Branded MCP pilot');
          const otherClientId = await register(audience, 'Unrelated OAuth client');
          const pilotLogin = 'sandbox-delegation@example.invalid';
          const pilotSubject = await field(await admin('/v2/users/human', 'POST', {
            username: 'sandbox-delegation', profile: { givenName: 'Sandbox', familyName: 'Delegation' },
            email: { email: pilotLogin, isVerified: true },
            password: { password: humanPassword, changeRequired: false },
          }), 'userId');
          const firstProject = run([server, 'bootstrap', pilotSubject, '5'], adminSettings);
          const secondProject = run([server, 'bootstrap', pilotSubject, '5'], adminSettings);
          if (![firstProject, secondProject].every(id => /^[1-9][0-9]{0,18}$/.test(id))) throw new Error('Invalid MCP pilot project');
          const firstProjectName = 'Customer Portal';
          const secondProjectName = 'Platform API';
          run([server, 'set-project-display', firstProject, firstProjectName, 'globe'], adminSettings);
          run([server, 'set-project-display', secondProject, secondProjectName, 'cube'], adminSettings);
          run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
            INSERT INTO apps (project,id,name,image,replicas,generation,state,provider) VALUES
              (${firstProject}, 6101, 'first-pilot-app', 'fixture', 1, 1, 2, 'reference-container-v1'),
              (${secondProject}, 6102, 'second-pilot-app', 'fixture', 1, 1, 2, 'reference-container-v1');
          `]);
          const manageAudience = await field(await admin('/management/v1/projects', 'POST', { name: 'MCP consent account management' }), 'id');
          const management = await zitadelPkce({
            issuer, audience: manageAudience, login: pilotLogin, password: humanPassword,
            subject: pilotSubject, loginCredential, actions: [], includeEmail: true,
            register: async (accountRedirect, accountOrigin) => field(await admin(`/management/v1/projects/${manageAudience}/apps/oidc`, 'POST', {
              name: 'Delegation owner account', appType: 'OIDC_APP_TYPE_NATIVE', authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
              redirectUris: [accountRedirect], responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
              grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'], accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
              devMode: true, skipNativeAppSuccessPage: true, loginVersion: { loginV2: { baseUri: accountOrigin } },
            }), 'clientId'),
          });
          const loginBridgeFile = resolve(dir, 'mcp-delegation-login-key');
          const tokenBridgeFile = resolve(dir, 'mcp-delegation-token-key');
          writeFileSync(loginBridgeFile, randomBytes(32).toString('hex'), { mode: 0o600 });
          writeFileSync(tokenBridgeFile, randomBytes(32).toString('hex'), { mode: 0o600 });
          const delegatedCoreConfig = resolve(dir, 'mcp-delegation.yml');
          writeFileSync(delegatedCoreConfig, JSON.stringify({
            accounts: { audience: manageAudience, client_id: management.clientId, userinfo_url: `${issuer}/oidc/v1/userinfo` },
            mcp_delegations: { client_id: pilotId, login_secret_file: loginBridgeFile, token_secret_file: tokenBridgeFile },
          }));
          const corePort = await port();
          const pilotCoreOrigin = `http://127.0.0.1:${corePort}`;
          const pilotCore = Bun.spawn([server, '--config', delegatedCoreConfig, 'api'], {
            env: { ...env, ...settings, CLOUD_MCP_AUDIENCE: pilotAudience,
              CLOUD_HTTP_LISTEN: `127.0.0.1:${corePort}`, CLOUD_PUBLIC_ORIGIN: pilotCoreOrigin, CLOUD_GRPC_DISABLED: '1' },
            stdout: 'inherit', stderr: 'inherit',
          });
          services.add(pilotCore);
          await until('scoped MCP Core', async () => (await fetch(`${pilotCoreOrigin}/healthz`)).ok);
          const pilotScope = await field(await admin('/management/v1/actions', 'POST', {
            name: 'sandboxBrandedMcpScope',
            script: `function sandboxBrandedMcpScope(ctx, api) {
              if (ctx.v1.getUser().id === ${JSON.stringify(pilotSubject)} && ctx.v1.application.getClientId() === ${JSON.stringify(pilotId)}) {
                api.v1.claims.setClaim("scope", "apps.read");
              }
            }`,
            timeout: '2s', allowedToFail: false,
          }), 'id');
          const pilotTrigger = await admin('/management/v1/flows/2/trigger/5', 'POST', { actionIds: [action, pilotScope] });
          if (!pilotTrigger.ok) throw new Error(`Could not register the branded MCP scope mapping (${pilotTrigger.status})`);
          const loginServer = env.SPITZLI_MCP_LOGIN_SERVER;
          const sessionSecret = randomBytes(48).toString('base64url');
          const children = innerPorts.map(innerPort => Bun.spawn(['node', loginServer], {
            env: {
              ...env, PORT: String(innerPort), HOSTNAME: '127.0.0.1', OTEL_SDK_DISABLED: 'true',
              ZITADEL_API_URL: issuer, ZITADEL_SERVICE_USER_TOKEN: loginCredential,
              ZITADEL_SESSION_COOKIE_SECRET: sessionSecret,
              SPITZLI_MCP_CONSENT_ORIGIN: loginOrigin, SPITZLI_MCP_CONSENT_CLIENT_ID: pilotId,
              SPITZLI_MCP_CONSENT_AUDIENCE: pilotAudience, SPITZLI_MCP_CONSENT_CLIENT_NAME: 'Sandbox MCP',
              SPITZLI_MCP_CONSENT_REQUIRED: 'true',
              SPITZLI_MCP_CONSENT_STORE_URL_FILE: storeUrlFile,
              SPITZLI_MCP_DELEGATION_CORE_URL: pilotCoreOrigin,
              SPITZLI_MCP_DELEGATION_ISSUER: issuer,
              SPITZLI_MCP_DELEGATION_LOGIN_SECRET_FILE: loginBridgeFile,
              SPITZLI_MCP_DELEGATION_TOKEN_SECRET_FILE: tokenBridgeFile,
            },
            stdout: 'inherit', stderr: 'inherit',
          }));
          for (const child of children) services.add(child);
          for (const innerPort of innerPorts) {
            await until('branded MCP login', async () => (await fetch(`http://127.0.0.1:${innerPort}/ui/v2/login/ready`)).ok);
          }
          const { testMcpLogin } = await import('./mcp-login-evidence');
          await testMcpLogin({
            origin: loginOrigin, issuer, redirectUri, audience: pilotAudience, clientId: pilotId, otherClientId,
            login: pilotLogin, password: humanPassword, screenshot: env.SPITZLI_BRANDED_MCP_SCREENSHOT,
            core: pilotCoreOrigin, firstProject, secondProject, firstProjectName, secondProjectName,
            ownerToken: management.accessToken, mobileScreenshot: env.SPITZLI_BRANDED_MCP_MOBILE_SCREENSHOT,
          });
          log('MCP project delegation, reverse code exchange, direct-issuer denial, isolated revocation and concurrent consent passed');
          for (const child of children) child.kill();
          await Promise.all(children.map(child => child.exited));
          for (const child of children) services.delete(child);
        } finally {
          await Promise.all([loginEdge.stop(true), listener.stop(true)]);
        }
      }
      const { accessToken: interactive } = await zitadelPkce({
        issuer, audience: delegateAudience, login: humanLogin, password: humanPassword, subject: humanSubject, loginCredential, actions,
        consentScreenshot: env.SPITZLI_MCP_CONSENT_SCREENSHOT,
        register: async (redirectUri, loginOrigin) => {
          const clientId = await field(await admin(`/management/v1/projects/${delegateAudience}/apps/oidc`, 'POST', {
            name: 'Sandbox MCP', appType: 'OIDC_APP_TYPE_NATIVE', authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
            redirectUris: [redirectUri], responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
            grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'], accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
            devMode: true, skipNativeAppSuccessPage: true, loginVersion: { loginV2: { baseUri: loginOrigin } },
          }), 'clientId');
          const interactiveAction = await field(await admin('/management/v1/actions', 'POST', {
            name: 'sandboxInteractiveDelegate',
            script: `function sandboxInteractiveDelegate(ctx, api) {
              if (ctx.v1.getUser().id === ${JSON.stringify(humanSubject)} && ctx.v1.application.getClientId() === ${JSON.stringify(clientId)}) {
                api.v1.claims.setClaim("scope", ${JSON.stringify(actions.join(' '))});
              }
            }`,
            timeout: '2s', allowedToFail: false,
          }), 'id');
          const update = await admin('/management/v1/flows/2/trigger/5', 'POST', { actionIds: [action, interactiveAction] });
          if (!update.ok) throw new Error(`Could not register the MCP consent token action (${update.status})`);
          return clientId;
        },
      });
      const interactiveCatalog = () => mcp(interactive, 'tools/list', {});
      const readOperation = () => mcp(interactive, 'tools/call', { name: 'operations_v1_get', arguments: {
        project: { value: project }, operation: original.operation,
      } }, 'operations_v1_get');
      if (JSON.stringify((await interactiveCatalog()).tools) !== '[]' || !forbidden(await readOperation())) {
        throw new Error('Approved consent gave an unlinked user Cloud IAM access');
      }
      run(link(humanSubject), adminSettings);
      if (JSON.stringify((await interactiveCatalog()).tools) !== JSON.stringify(catalog.tools)) {
        throw new Error('Interactive MCP login did not receive the read-only catalog');
      }
      if (!(await readOperation()).structuredContent) throw new Error('Interactive MCP login could not read its operation');
      if (!forbidden(await tryWrite(interactive))) throw new Error('Interactive read-only delegation permitted a write');
      const neighborReceipt = asRecord(await allowedB.json());
      const crossTenant = await mcp(interactive, 'tools/call', { name: 'operations_v1_get', arguments: {
        project: { value: neighbor }, operation: neighborReceipt.operation,
      } }, 'operations_v1_get');
      if (!forbidden(crossTenant)) throw new Error('Interactive delegation exposed a foreign project');
      async function probe(mode: 'hidden' | 'visible', token = interactive) {
        const child = Bun.spawn([resolve('target/debug/m5-mcp-client'), mode], {
          env: { ...env, TEST_ORIGIN: publicOrigin, TEST_CA: trust, TEST_MCP_TOKEN: token,
            TEST_PROJECT: project, TEST_NEIGHBOR: neighbor }, stdout: 'pipe', stderr: 'inherit',
        });
        services.add(child);
        const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        services.delete(child);
        if (exit !== 0) throw new Error(`Independent MCP client failed (${mode})`);
        return output.trim();
      }
      await probe('hidden');
      extensionAdmin('grant', project, humanSubject);
      // Alice and the interactive user share a principal, but Alice's token has only apps.read.
      await probe('hidden', wrong);
      const extensionRequestId = await probe('visible');
      if (!/^[a-f0-9]{32}$/.test(extensionRequestId)) throw new Error('Independent MCP client omitted the request ID');
      extensionAdmin('revoke', project, humanSubject);
      await probe('hidden');
      audit(`DELETE FROM project_roles WHERE project=${project} AND principal=${principal}`);
      if (JSON.stringify((await interactiveCatalog()).tools) !== '[]' || !forbidden(await readOperation())) {
        throw new Error('Interactive MCP login kept access after IAM revocation');
      }
      if (audit(`SELECT count(*) FROM idempotency WHERE project=${project} AND key IN ('denied','denied-by-delegation','bad-audience','dual-audience')`) !== '0') {
        throw new Error('A denied request persisted an operation receipt');
      }
      for (const child of [localCore, extensionProvider]) child.kill('SIGTERM');
      await Promise.all([localCore.exited, extensionProvider.exited]);
      services.delete(localCore);
      services.delete(extensionProvider);
      const [coreOutput, providerOutput] = await Promise.all([coreLogs, providerLogs]);
      const providerReads = providerOutput.split('\n').filter(line => line.includes('project status request received'));
      if (providerReads.length !== 1 || !coreOutput.includes(extensionRequestId) || !providerOutput.includes(extensionRequestId)) {
        throw new Error('Local onboarding did not preserve request correlation or dispatched a denied call');
      }
      if ([coreOutput, providerOutput].some(output => [interactive, wrong, extensionToken].some(secret => output.includes(secret)))) {
        throw new Error('Local onboarding logs contained credentials');
      }
      log('Zitadel browser login verified: explicit consent and refusal, scope limits, S256 PKCE, tenant denial and live IAM revocation');
      log('local onboarding verified: Zitadel consent, independent RMCP discovery and call, separate scope and grant, correlated provider read and revocation');

      const accountAudience = await field(await admin('/management/v1/projects', 'POST', { name: 'Cloud Account' }), 'id');
      const accountOrganization = await field(await admin('/v2/organizations', 'POST', { name: 'Cloud Customers' }), 'organizationId');
      const accountLogin = 'sandbox-account@example.invalid';
      const accountSubject = await field(await admin('/v2/users/human', 'POST', {
        organization: { orgId: accountOrganization },
        username: 'sandbox-new-account', profile: { givenName: 'Sandbox', familyName: 'Account' },
        email: { email: accountLogin, isVerified: true },
        password: { password: humanPassword, changeRequired: false },
      }), 'userId');
      const staffLogin = 'sandbox-staff-account@example.invalid';
      const newStaff = await admin('/v2/users/human', 'POST', {
        username: 'sandbox-staff-account', profile: { givenName: 'Sandbox', familyName: 'Staff' },
        email: { email: staffLogin, isVerified: true },
        password: { password: humanPassword, changeRequired: false },
      });
      const staffSubject = await field(newStaff.clone(), 'userId');
      const staffOrganization = asRecord(asRecord(await newStaff.json()).details).resourceOwner;
      if (typeof staffOrganization !== 'string' || staffOrganization === accountOrganization) {
        throw new Error('Expected distinct Zitadel Staff and Cloud organizations');
      }
      const consoleToken = await zitadelPkce({
        issuer, audience: accountAudience, login: accountLogin, password: humanPassword,
        subject: accountSubject, loginCredential, actions: [], includeEmail: true, includeResourceOwner: true,
        additionalUser: { login: staffLogin, subject: staffSubject },
        register: async (redirectUri, loginOrigin) => field(await admin(`/management/v1/projects/${accountAudience}/apps/oidc`, 'POST', {
          name: 'Sandbox Account', appType: 'OIDC_APP_TYPE_NATIVE', authMethodType: 'OIDC_AUTH_METHOD_TYPE_NONE',
          redirectUris: [redirectUri], responseTypes: ['OIDC_RESPONSE_TYPE_CODE'],
          grantTypes: ['OIDC_GRANT_TYPE_AUTHORIZATION_CODE'], accessTokenType: 'OIDC_TOKEN_TYPE_JWT',
          devMode: true, skipNativeAppSuccessPage: true, loginVersion: { loginV2: { baseUri: loginOrigin } },
        }), 'clientId'),
      });
      const accountConfig = resolve(dir, 'zitadel-accounts.yml');
      writeFileSync(accountConfig, JSON.stringify({
        accounts: {
          audience: accountAudience, client_id: consoleToken.clientId, userinfo_url: `${issuer}/oidc/v1/userinfo`,
          required_userinfo_claim: { name: 'urn:zitadel:iam:user:resourceowner:id', value: accountOrganization },
          self_service_registration: true,
        },
        operator_identity: {
          issuer, audience: 'sandbox-private-operator', client_id: 'sandbox-private-operator-client',
          userinfo_url: `${issuer}/oidc/v1/userinfo`, subjects: [staffSubject],
          required_userinfo_claim: { name: 'urn:zitadel:iam:user:resourceowner:id', value: staffOrganization },
        },
      }));
      const accountCore = Bun.spawn([server, '--config', accountConfig, 'api'], {
        env: { ...env, ...settings, CLOUD_GRPC_DISABLED: '1' }, stdout: 'inherit', stderr: 'inherit',
      });
      services.add(accountCore);
      await ready('Zitadel account Core');
      const onboard = (token: string, route = 'register') => fetch(`${publicOrigin}/v1/account/${route}`, {
        method: 'POST', tls, headers: { authorization: `Bearer ${token}` },
      });
      const approved = await onboard(consoleToken.accessToken);
      const refused = await onboard(consoleToken.idToken);
      const machine = await onboard(await alice.token(accountAudience, 'email'));
      if (approved.status !== 200 || refused.status !== 401 || machine.status !== 401) {
        const claims = asRecord(JSON.parse(Buffer.from(consoleToken.accessToken.split('.')[1] ?? '', 'base64url').toString()));
        const userinfo = await fetch(`${issuer}/oidc/v1/userinfo`, {
          headers: { authorization: `Bearer ${consoleToken.accessToken}` },
        });
        const expectedAudience = Array.isArray(claims.aud) ? claims.aud.includes(accountAudience) : claims.aud === accountAudience;
        console.error('Zitadel account credential profile', {
          expectedAudience, azpPresent: typeof claims.azp === 'string', azpMatches: claims.azp === consoleToken.clientId,
          clientIdPresent: typeof claims.client_id === 'string', clientIdMatches: claims.client_id === consoleToken.clientId,
          userinfoStatus: userinfo.status,
        });
        await userinfo.body?.cancel();
        throw new Error(`Zitadel account credential separation failed (access=${approved.status}, ID=${refused.status}, machine=${machine.status})`);
      }
      const account = asRecord(await approved.json());
      const repeated = await onboard(consoleToken.accessToken);
      const sameAccount = asRecord(await repeated.json());
      if (repeated.status !== 200 || sameAccount.workspace !== account.workspace || sameAccount.project !== account.project) {
        throw new Error('Zitadel registration did not return the same workspace and project on retry');
      }
      const accountList = await fetch(`${publicOrigin}/v1/account/workspaces`, {
        tls, headers: { authorization: `Bearer ${consoleToken.accessToken}` },
      });
      if (accountList.status !== 200
          || JSON.stringify(asRecord(await accountList.json()).items) !== JSON.stringify([{ id: account.workspace, personal: true, name: 'Personal workspace' }])) {
        throw new Error('Zitadel account did not list its new personal workspace');
      }
      const staffToken = consoleToken.additionalAccessToken;
      if (!staffToken || (await onboard(staffToken)).status !== 403) {
        throw new Error('Zitadel registration must reject Staff through the customer client');
      }
      const staffAccount = await onboard(staffToken, 'personal-workspace');
      if (staffAccount.status !== 200 || asRecord(await staffAccount.json()).workspace === account.workspace) {
        throw new Error(`Zitadel Staff could not use the customer client with a separate workspace (${staffAccount.status})`);
      }
      log('Zitadel account authorization code, JWT access token, verified home organization, ID-token rejection and idempotent workspace registration passed');
      log('Zitadel Staff and Cloud users used the same customer OIDC client, with Cloud-only registration and separate workspaces');
    });
  }
} finally {
  await stop();
}
