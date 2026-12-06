import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { allScopes, apiAudience, mcpAudience, startIssuer } from '../tests/issuer';
import { asRecord, image, rpcMeta } from '../tests/client';

const issuer = startIssuer();
const mode = process.argv[2] ?? 'test';
if (!['test', 'serve', 'zitadel', 'baseline'].includes(mode)) throw new Error('Expected sandbox mode test, serve, zitadel or baseline');
const suffix = randomBytes(5).toString('hex');
const pg = `spitzli-rebuild-db-${suffix}`;
const proxy = `spitzli-rebuild-proxy-${suffix}`;
const zitadel = `spitzli-rebuild-oidc-${suffix}`;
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
let shuttingDown = false;
const services = new Set<ReturnType<typeof Bun.spawn>>();
async function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const service of services) service.kill('SIGTERM');
  await Promise.all([...services].map(service => service.exited));
  await issuer.stop();
  if (zitadelStarted) run(['docker', 'stop', '-t', '3', zitadel], {}, true);
  if (proxyStarted) run(['docker', 'stop', '-t', '1', proxy], {}, true);
  if (dbStarted) run(['docker', 'stop', '-t', '1', pg], {}, true);
  if (networkCreated) run(['docker', 'network', 'rm', network], {}, true);
  rmSync(dir, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().then(() => process.exit()); });
}

try {
  run(['docker', 'run', '--detach', '--rm', '--name', pg, '-e', 'POSTGRES_PASSWORD',
    '-p', '127.0.0.1::5432', 'postgres:18.6'], { POSTGRES_PASSWORD: password });
  dbStarted = true;
  const portLine = run(['docker', 'port', pg, '5432/tcp']);
  const dbAuthority = `postgresql://postgres:${password}@${portLine}`;
  await until('PostgreSQL', () => Bun.spawnSync(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'SELECT 1'],
    { stderr: 'ignore' }).exitCode === 0);
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE cloud', '-c', 'CREATE DATABASE fixture']);
  const [http, grpc, tls, grpcTls, remote] = await Promise.all(Array.from({ length: 5 }, port));
  if (!http || !grpc || !tls || !grpcTls || !remote) throw new Error('Failed to allocate local ports');
  const publicOrigin = `https://127.0.0.1:${tls}`;
  const base = {
    CLOUD_DSN: `${dbAuthority}/cloud`,
    CLOUD_ISSUER: issuer.origin,
    CLOUD_API_AUDIENCE: apiAudience,
    CLOUD_MCP_AUDIENCE: mcpAudience,
    CLOUD_HTTP_LISTEN: `127.0.0.1:${http}`,
    CLOUD_GRPC_LISTEN: `127.0.0.1:${grpc}`,
    CLOUD_PUBLIC_ORIGIN: publicOrigin,
  };
  const cert = resolve(dir, 'cert.pem');
  const key = resolve(dir, 'key.pem');
  run(['openssl', 'req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout', key, '-out', cert], {}, true);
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

  const server = resolve('target/debug/server');
  if (mode === 'baseline') {
    const binary = resolve('target/minimal/debug/server');
    const before = performance.now();
    const child = Bun.spawn([binary], { env: { ...env, CLOUD_DSN: base.CLOUD_DSN,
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
      binaryBytes: statSync(binary).size, idleRssKiB: Number(/VmRSS:\s+(\d+)/.exec(idleStatus)?.[1]),
      startupMs, samples: samples.length, errors: 0,
      healthMs: { p50: ordered[49], p95: ordered[94], p99: ordered[98] },
    }));
  } else if (mode === 'zitadel') {
    await zitadelEvidence();
  } else {
    const project = run([server, 'bootstrap', 'developer-a', '64'], base);
    const neighbor = run([server, 'bootstrap', 'developer-b', '8'], base);
    const fixture = { FIXTURE_DSN: `${dbAuthority}/fixture` };
    const token = randomBytes(32).toString('hex');
    const test = {
      ...base, ...fixture, TEST_ORIGIN: publicOrigin, TEST_PROJECT: project, TEST_NEIGHBOR: neighbor,
      TEST_GRPC: `127.0.0.1:${grpc}`, TEST_GRPC_TLS: `localhost:${grpcTls}`, TEST_CA: cert,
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
      tls: { ca: await Bun.file(cert).text() },
    })).ok);
    if (mode === 'serve') {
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
      await stopChild(core);

      const providerCommand = [resolve('target/debug/remote-provider')];
      const providerConfig = { PROVIDER_LISTEN: `127.0.0.1:${remote}`, PROVIDER_TOKEN: token };
      let external = await launch(providerCommand, { ...fixture, ...providerConfig });
      const remoteConfig = { CLOUD_PROVIDER_ENDPOINT: `http://127.0.0.1:${remote}`, PROVIDER_TOKEN: token };
      core = await launch([server], { ...base, ...remoteConfig });
      await ready();
      await launch(['bun', 'test', 'tests/conformance.test.ts'], { ...test, TEST_MODE: 'remote' }, true);
      await stopChild(external);
      const ca = await Bun.file(cert).text();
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
        const dump = resolve(dir, `${name}.pgdump`);
        run(['pg_dump', '--format=custom', '--file', dump, `${dbAuthority}/${name}`]);
        run(['pg_restore', '--exit-on-error', '--dbname', `${dbAuthority}/${name}_restored`, dump]);
      }
      const restored = { ...base, CLOUD_DSN: `${base.CLOUD_DSN}_restored` };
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
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE cloud_clock']);
      await launch(['cargo', 'test', '--locked', '-p', 'server', '--', '--ignored', '--test-threads=1'], {
        ...test, ...remoteConfig, FIXTURE_DSN: `${fixture.FIXTURE_DSN}_restored`,
        CLOUD_CLOCK_DSN: `${dbAuthority}/cloud_clock`,
      }, true);
      await stopChild(core);
      await launch([server], { ...restored, ...remoteConfig, CLOUD_GRPC_DISABLED: '1' });
      await ready();
      const restOnly = await create('rest-with-grpc-disabled');
      if (restOnly.status !== 202) throw new Error('REST depended on the gRPC listener');
      log('native, remote, REST-disabled and gRPC-disabled suites passed');
    }
  }

  async function zitadelEvidence() {
    const zitadelPort = await port();
    const issuer = `http://127.0.0.1:${zitadelPort}`;
    const patPath = resolve(dir, 'setup.pat');
    const hosts = resolve(dir, 'zitadel-hosts');
    writeFileSync(hosts, '127.0.0.1 localhost\n');
    run(['docker', 'network', 'create', network]);
    networkCreated = true;
    run(['docker', 'network', 'connect', '--alias', 'database', network, pg]);
    run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE zitadel']);
    const config = {
      ZITADEL_MASTERKEY: randomBytes(16).toString('hex'),
      ZITADEL_DATABASE_POSTGRES_DSN: `postgresql://postgres:${password}@database:5432/zitadel?sslmode=disable`,
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_USERNAME: 'sandbox-admin',
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_MACHINE_NAME: 'Local test bootstrap',
      ZITADEL_FIRSTINSTANCE_ORG_MACHINE_PAT_EXPIRATIONDATE: new Date(Date.now() + 86400000).toISOString(),
      ZITADEL_FIRSTINSTANCE_PATPATH: '/sandbox/setup.pat',
      ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD: `Z!${randomBytes(16).toString('hex')}`,
      ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED: 'false',
    };
    run(['docker', 'run', '--detach', '--rm', '--name', zitadel, '--network', network, '-p', `127.0.0.1:${zitadelPort}:8080`, '--user', String(process.getuid?.() ?? 1000),
      '--mount', `type=bind,source=${dir},target=/sandbox`,
      '--mount', `type=bind,source=${hosts},target=/etc/hosts,readonly`, ...Object.keys(config).flatMap(name => ['-e', name]),
      'ghcr.io/zitadel/zitadel:v4.15.0', 'start-from-init', '--init-projections', '--masterkeyFromEnv', '--tlsMode', 'disabled',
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
    function admin(path: string, method: string, input: unknown) {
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
    const project = run([server, 'bootstrap', alice.subject, '5'], settings);
    const neighbor = run([server, 'bootstrap', bob.subject, '5'], settings);
    const child = Bun.spawn([server], { env: { ...env, ...settings, ...fixtures }, stdout: 'inherit', stderr: 'inherit' });
    services.add(child);
    await until('Cloud API with Zitadel', async () => (await fetch(`${publicOrigin}/healthz`, { tls: { ca: await Bun.file(cert).text() } })).ok);
    await Bun.file(cert).text().then(async ca => {
      const path = `${publicOrigin}/v1/projects/${project}/apps`;
      async function attempt(token: string, key: string, target = path) {
        return fetch(target, { method: 'POST', tls: { ca }, headers: {
          authorization: `Bearer ${token}`, 'idempotency-key': key, 'content-type': 'application/json',
        }, body: JSON.stringify({ name: 'zitadel-demo', image: `registry.example/test@sha256:${'a'.repeat(64)}` }) });
      }
      const [a, b, wrong] = await Promise.all([alice.token(audience), bob.token(audience), alice.token(delegateAudience, 'apps.read')]);
      const allowed = await attempt(a, 'allowed');
      const denied = await attempt(b, 'denied');
      const allowedB = await attempt(b, 'allowed', `${publicOrigin}/v1/projects/${neighbor}/apps`);
      const wrongAudience = await attempt(wrong, 'bad-audience');
      if (allowed.status !== 202 || denied.status !== 403 || allowedB.status !== 202 || wrongAudience.status !== 401) {
        throw new Error(`Unexpected Zitadel checks: ${allowed.status}/${denied.status}/${allowedB.status}/${wrongAudience.status}`);
      }
      log('Zitadel-issued JWTs verified: two tenants admitted in own project, cross-tenant deny, wrong-audience deny');
      const payload = wrong.split('.')[1];
      if (!payload) throw new Error('Zitadel did not issue a JWT');
      const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const scope: unknown = claims && Object.getOwnPropertyDescriptor(claims, 'scope')?.value;
      if (typeof scope !== 'string' || !scope.split(' ').includes('apps.read')) {
        throw new Error('Zitadel did not assert the configured delegation scope');
      }
      const mcp = async (method: string, params: Record<string, unknown>, name?: string) => {
        const response = await fetch(`${publicOrigin}/mcp`, { method: 'POST', tls: { ca }, headers: {
          authorization: `Bearer ${wrong}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': method,
          ...(name ? { 'mcp-name': name } : {}),
        }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: rpcMeta } }) });
        return asRecord(asRecord(await response.json()).result);
      };
      const catalog = await mcp('tools/list', {});
      if (!Array.isArray(catalog.tools) || catalog.tools.length !== 3) throw new Error('Unexpected delegated tool catalog');
      const original = asRecord(await allowed.json());
      const read = await mcp('tools/call', { name: 'operations_v1_get', arguments: {
        project: { value: project }, operation: original.operation,
      } }, 'operations_v1_get');
      if (!read.structuredContent || read.isError) throw new Error('Delegated operation read failed');
      const forbidden = await mcp('tools/call', { name: 'apps_v1_create', arguments: {
        project: { value: project }, idempotencyKey: 'denied-by-delegation',
        name: 'must-deny', image: `registry.example/test@sha256:${'a'.repeat(64)}`,
      } }, 'apps_v1_create');
      if (forbidden.isError !== true) throw new Error('Read-only delegation permitted a write');
      log('Zitadel-issued MCP token verified: scoped discovery, delegated read and write denied');
    });
  }
} finally {
  await stop();
}
