import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { resolve } from 'node:path';
import { allScopes, apiAudience, mcpAudience, startIssuer } from '../tests/issuer';
import { asRecord, image, rpcMeta } from '../tests/client';
import { benchmarkPostgres } from './postgres-bench';
import { extensionEvidence } from './extension-evidence';
import { extensionLifecycle } from './extension-lifecycle';
import { privateExtensionEvidence } from './extension-private';

const issuer = startIssuer();
const mode = process.argv[2] ?? 'test';
if (!['test', 'serve', 'zitadel', 'baseline', 'docker', 'dragonfly', 'dragonfly-tls', 'postgres-load', 'extension', 'extension-private'].includes(mode)) throw new Error('Unknown sandbox mode');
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
async function stop() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const service of services) service.kill('SIGTERM');
  await Promise.all([...services].map(service => service.exited));
  await issuer.stop();
  if (zitadelStarted) run(['docker', 'stop', '-t', '3', zitadel], {}, true);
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
    '-p', '127.0.0.1::5432', 'postgres:18.6', ...(mode === 'postgres-load' ? [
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
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', `
    CREATE ROLE spitzli_api NOLOGIN;
    CREATE ROLE spitzli_worker NOLOGIN;
    CREATE ROLE sandbox_api LOGIN PASSWORD '${apiPassword}' IN ROLE spitzli_api;
    CREATE ROLE sandbox_worker LOGIN PASSWORD '${workerPassword}' IN ROLE spitzli_worker;
  `]);
  const adminDsn = `${dbAuthority}/cloud`;
  function runtimeDatabase(dsn: string) {
    const api = new URL(dsn);
    const worker = new URL(dsn);
    api.username = 'sandbox_api';
    api.password = apiPassword;
    worker.username = 'sandbox_worker';
    worker.password = workerPassword;
    return { CLOUD_DSN: api.href, CLOUD_WORKER_DSN: worker.href };
  }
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
  const separateTrust = extensionMode || mode === 'zitadel';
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

  const server = resolve(mode === 'baseline' ? 'target/minimal/debug/server' : 'target/debug/server');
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
  } else if (mode === 'zitadel') {
    await zitadelEvidence(issuer);
  } else {
    const project = run([server, 'bootstrap', 'developer-a', '64'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
    const neighbor = run([server, 'bootstrap', 'developer-b', '8'], { ...base, CLOUD_ADMIN_DSN: adminDsn });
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
      tls: { ca: await Bun.file(trust).text() },
    })).ok);
    if (extensionMode) {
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
    } else if (mode === 'dragonfly' || mode === 'dragonfly-tls') {
      await dragonflyEvidence(http, mode === 'dragonfly-tls');
    } else if (mode === 'postgres-load') {
      await benchmarkPostgres({
        postgres: pg, database: adminDsn, fixture: fixture.FIXTURE_DSN,
        project, token: test.TEST_TOKEN, until,
        pg: (dsn, sql) => run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', dsn, '-c', sql]),
        bootstrap: dsn => run([server, 'bootstrap', 'developer-a', '256'], { ...base, CLOUD_ADMIN_DSN: dsn }),
        async launchCore(dsn, fixtureDsn) {
          const listen = await port();
          const origin = `http://127.0.0.1:${listen}`;
          const child = await launch([server], {
            ...base, ...runtimeDatabase(dsn), FIXTURE_DSN: fixtureDsn, CLOUD_HTTP_LISTEN: `127.0.0.1:${listen}`,
            CLOUD_GRPC_DISABLED: '1',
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
      run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', `${dbAuthority}/postgres`, '-c', 'CREATE DATABASE cloud_clock',
        '-c', 'CREATE DATABASE cloud_migrations', '-c', 'CREATE DATABASE cloud_extension_migrations']);
      await launch(['cargo', 'test', '--locked', '-p', 'server', '--', '--ignored', '--test-threads=1'], {
        ...test, ...remoteConfig, FIXTURE_DSN: `${fixture.FIXTURE_DSN}_restored`,
        CLOUD_ADMIN_DSN: adminDsn,
        CLOUD_CLOCK_DSN: `${dbAuthority}/cloud_clock`,
        CLOUD_MIGRATIONS_DSN: `${dbAuthority}/cloud_migrations`,
        CLOUD_EXTENSION_MIGRATIONS_DSN: `${dbAuthority}/cloud_extension_migrations`,
      }, true);
      await stopChild(core);
      await launch([server], { ...restored, ...remoteConfig, CLOUD_GRPC_DISABLED: '1' });
      await ready();
      const restOnly = await create('rest-with-grpc-disabled');
      if (restOnly.status !== 202) throw new Error('REST depended on the gRPC listener');
      log('native, remote, REST-disabled and gRPC-disabled suites passed');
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
      writeFileSync(resolve(dir, passwordFile), password + '\n', { mode: 0o600 });
      writeFileSync(config, [
        'cache:',
        '  backend: dragonfly',
        `  url: ${endpoint}`,
        `  password_file: ${passwordFile}`,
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
      const cache = new Bun.RedisClient(cacheUrl.toString(), cacheOptions);
      try {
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

        issuer.setAvailable(true);
        await cache.set(cacheKey, 'invalid-key-set');
        if ((await fetch(second + location, { headers })).status !== 200) {
          throw new Error('Corrupt cache entry did not fall back to the issuer');
        }
        run(['docker', 'stop', '-t', '3', dragonfly], {}, true);
        if ((await fetch(second + location, { headers })).status !== 200) {
          throw new Error('Core did not fall back to the issuer after Dragonfly stopped');
        }
        log(`Dragonfly (${encrypted ? 'TLS' : 'loopback'}) verified: shared issuer keys, bounded TTL, expired token denied and fallback on corruption or outage`);
      } finally {
        cache.close();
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
        run([...engine, 'commit', '--change', 'CMD ["sleep","86400"]', '--change', `LABEL demo.version=${version}`, seed, tag]);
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
      if (!Array.isArray(catalog.tools) || catalog.tools.length !== 3) throw new Error('Unexpected delegated tool catalog');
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
      const interactive = await zitadelPkce({
        issuer, audience: delegateAudience, login: humanLogin, password: humanPassword, subject: humanSubject, loginCredential, actions,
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
    });
  }
} finally {
  await stop();
}
