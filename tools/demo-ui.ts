import { randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { accountAudience, accountClient, apiAudience, type startIssuer } from '../tests/issuer';
import { startUpdateDemo } from './update-demo';
import { UpdateConflict } from '../apps/operator/updates';
import { startMailDemo } from './mail-demo';
import { asRecord, image } from '../tests/client';

type Settings = Record<string, string>;
type Child = { kill(signal?: 'SIGTERM'): void; exited: Promise<number> };
type DemoContext = {
  dir: string;
  server: string;
  adminDsn: string;
  base: Settings;
  issuer: ReturnType<typeof startIssuer>;
  port(this: void): Promise<number>;
  run(this: void, cmd: string[], extra?: Settings, quiet?: boolean): string;
  launch(this: void, cmd: string[], extra: Settings): Promise<Child>;
  until(this: void, label: string, check: () => boolean | Promise<boolean>): Promise<void>;
};

const demoUsers = [
  { key: 'lea', name: 'Leas Workspace', subject: 'demo-lea' },
  { key: 'tim', name: 'Tims Workspace', subject: 'demo-tim' },
] as const;
const decimal = (input: unknown): string => {
  if (typeof input !== 'string' || !/^[1-9][0-9]{0,18}$/.test(input)) {
    throw new Error('Ungültige Ressource.');
  }
  return input;
};
const text = (input: unknown): string => {
  if (typeof input !== 'string' || input.length === 0 || input.length > 512) {
    throw new Error('Bitte gib einen gültigen Wert ein.');
  }
  return input;
};

// This resolver serves synthetic TXT records only. It never forwards queries.
export async function localDns() {
  const records = new Map<string, string>();
  const socket = createSocket('udp4');
  socket.on('message', (message, remote) => {
    if (message.length < 17 || message.readUInt16BE(4) !== 1) return;
    const labels: string[] = [];
    let offset = 12;
    while (offset < message.length && message[offset] !== 0) {
      const length = message[offset]!;
      if (length > 63 || offset + 1 + length >= message.length) return;
      labels.push(message.toString('ascii', offset + 1, offset + 1 + length));
      offset += 1 + length;
    }
    if (offset + 5 > message.length) return;
    const name = labels.join('.').toLowerCase();
    const record = message.readUInt16BE(offset + 1) === 16 ? records.get(name) : undefined;
    const header = Buffer.alloc(12);
    header.writeUInt16BE(message.readUInt16BE(0), 0);
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(record ? 1 : 0, 6);
    const question = message.subarray(12, offset + 5);
    const txt = Buffer.from(record ?? '');
    const answer = Buffer.alloc(13 + txt.length);
    if (record) {
      answer.writeUInt16BE(0xc00c, 0);
      answer.writeUInt16BE(16, 2);
      answer.writeUInt16BE(1, 4);
      answer.writeUInt16BE(txt.length + 1, 10);
      answer[12] = txt.length;
      txt.copy(answer, 13);
    }
    socket.send(Buffer.concat(record ? [header, question, answer] : [header, question]),
      remote.port, remote.address);
  });
  await new Promise<void>((ready, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => { socket.off('error', reject); ready(); });
  });
  return { records, address: `127.0.0.1:${socket.address().port}`, stop: () => socket.close() };
}

export async function startDemoUi(ctx: DemoContext) {
  const { dir, server, base, adminDsn, issuer, run, launch, until } = ctx;
  const demoRoot = resolve(import.meta.dir, '../apps/demo');
  const build = Bun.spawn([process.execPath, 'build.ts'], {
    cwd: demoRoot, stdout: 'inherit', stderr: 'inherit',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  if (await build.exited !== 0) throw new Error('Failed to build the local SvelteKit demo');
  const dns = await localDns();
  let mail: Awaited<ReturnType<typeof startMailDemo>> | undefined;
  const rollout = await startUpdateDemo(dir, process.argv.includes('--test'));
  try {
    const corePort = await ctx.port();
    const coreOrigin = `http://127.0.0.1:${corePort}`;
    const coreEnv = {
      ...base, CLOUD_HTTP_LISTEN: `127.0.0.1:${corePort}`, CLOUD_PUBLIC_ORIGIN: coreOrigin, CLOUD_GRPC_DISABLED: '1',
    };
    const config = {
      accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${issuer.origin}/userinfo` },
      app_domains: { mode: 'reservations_only', dns_resolver: dns.address, allow_site: true },
      file_storage: {
        backends: {
          'demo-box': {
            backend: 'sftp', endpoint: '127.0.0.1:2222',
            credentials: { 'demo-lea-key': { user: 'fixture_lea', key_file: 'demo-lea-key' } },
          },
          'demo-objects': {
            backend: 's3', endpoint: 'https://objects.example.test', bucket: 'demo-files', region: 'us-east-1',
            credentials: { 'demo-tim-key': {
              access_key_file: 'demo-tim-access', secret_key_file: 'demo-tim-secret',
            } },
          },
        },
      },
    };
    mail = await startMailDemo(ctx, undefined, { file_storage: config.file_storage });
    const delivery = mail;
    const configFile = resolve(dir, 'demo.yml');
    writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const launchCore = (apiOnly = false) => launch(
      [server, '--config', configFile, ...(apiOnly ? ['api'] : [])], coreEnv);
    const ready = () => until('demo Core API', async () => (await fetch(coreOrigin + '/healthz')).ok);
    const boot = await launchCore(true);
    await ready();
    async function core(subject: string, path: string, method = 'GET', body?: object, generation?: number) {
      const token = path.startsWith('/v1/account/')
        ? issuer.accountToken(subject, true, {}, `${subject}@example.test`)
        : issuer.token(subject, apiAudience);
      const response = await fetch(coreOrigin + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
          ...(generation !== undefined ? { 'if-match': `"${generation}"` } : {}),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(6000),
      });
      const payload = await response.text();
      const value: unknown = !payload ? null
        : response.headers.get('content-type')?.includes('json') ? JSON.parse(payload) : payload;
      return { status: response.status, method, path, body: value };
    }
    const workspaces = await Promise.all(demoUsers.map(async user => {
      const response = await core(user.subject, '/v1/account/personal-workspace', 'POST');
      if (response.status !== 200) throw new Error('Demo workspace onboarding failed');
      const record = asRecord(response.body);
      return { ...user, id: decimal(record.workspace), project: decimal(record.project) };
    }));
    run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c',
      `UPDATE projects SET quota=8 WHERE id IN (${workspaces.map(entry => entry.project).join(',')})`]);
    boot.kill('SIGTERM');
    if (await boot.exited !== 0) throw new Error('Demo bootstrap API could not drain');

    const repo = resolve(dir, 'demo-repo');
    mkdirSync(repo);
    run(['git', 'init', '-q', '-b', 'main', repo]);
    run(['git', '-C', repo, '-c', 'commit.gpgsign=false', '-c', 'user.name=Demo', '-c', 'user.email=demo@example.test',
      'commit', '-q', '--allow-empty', '-m', 'Demo source']);
    const commit = run(['git', '-C', repo, 'rev-parse', 'HEAD']);
    const builder = resolve(dir, 'demo-builder.sh');
    writeFileSync(builder, `#!/bin/bash
set -eu
sleep .5
printf '{"commit":"%s","image":"%s@sha256:${'b'.repeat(64)}"}\\n' "$2" "$3"
`, { mode: 0o700 });
    const builds = {
      builder, projects: Object.fromEntries(workspaces.map(workspace => [workspace.project, {
        repository: repo, allowed_ref: 'refs/heads/main',
        publish_repository: `localhost:5000/demo-${workspace.key}`,
        deploy_repository: `localhost:5000/demo-${workspace.key}`,
        provider_instance: 'reference-container-v1',
      }])),
    };
    writeFileSync(configFile, JSON.stringify({ ...config, builds }), { mode: 0o600 });
    await launchCore();
    await ready();
    await launch([server, '--config', configFile, 'build-worker'], coreEnv);
    const metricsDsn = new URL(adminDsn);
    metricsDsn.username = 'sandbox_metrics';
    metricsDsn.password = randomBytes(24).toString('hex');
    run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', `
      CREATE ROLE sandbox_metrics LOGIN PASSWORD '${metricsDsn.password}';
      GRANT USAGE ON SCHEMA public TO sandbox_metrics;
      GRANT SELECT ON public.cloud_schema TO sandbox_metrics;
      GRANT EXECUTE ON FUNCTION public.cloud_queue_metrics() TO sandbox_metrics;`]);
    const metrics = () => run([server, 'queue-metrics'], { CLOUD_METRICS_DSN: metricsDsn.href });
    await Promise.all(workspaces.map(async entry => {
      const response = await core(entry.subject, `/v1/projects/${entry.project}/apps`, 'POST',
        { name: entry.key === 'lea' ? 'leas-api' : 'tims-website', image, replicas: 1 });
      if (response.status !== 202) throw new Error('Demo app seeding failed');
      const app = decimal(asRecord(asRecord(response.body).app).value);
      await until('seeded demo app', async () => {
        const status = await core(entry.subject, `/v1/projects/${entry.project}/apps/${app}`);
        return status.status === 200 && asRecord(status.body).state === 'RESOURCE_STATE_READY';
      });
      run([server, '--config', configFile, 'register-file-area', entry.id, entry.key === 'lea' ? 'Teamarchiv' : 'Medien',
        entry.key === 'lea' ? 'demo-box' : 'demo-objects',
        entry.key === 'lea' ? '/fixtures/lea' : '/fixtures/tim',
        `demo-${entry.key}-key`, '1073741824'], { CLOUD_ADMIN_DSN: adminDsn });
    }));

    async function action(input: Record<string, unknown>) {
      const selected = workspaces.find(entry => entry.key === input.workspace);
      if (!selected) return { status: 400, method: 'POST', path: '/api/action', body: 'Workspace fehlt.' };
      const project = `/v1/projects/${selected.project}`;
      const workspace = `/v1/account/workspaces/${selected.id}`;
      const work = `${workspace}/workload-identity`;
      const apps = `${project}/apps`;
      const domains = () => `${apps}/${decimal(input.app)}/domains`;
      const send = (path: string, method?: string, body?: object, generation?: number) =>
        core(selected.subject, path, method, body, generation);
      switch (input.action) {
        case 'apps.list': return send(apps);
        case 'apps.get': return send(`${apps}/${decimal(input.app)}`);
        case 'apps.create': return send(apps, 'POST', { name: text(input.name), image, replicas: 1 });
        case 'builds.start': {
          const path = `${apps}/${decimal(input.app)}`;
          const app = await send(path);
          if (app.status !== 200) return app;
          const generation = asRecord(app.body).generation;
          if (typeof generation !== 'number') throw new Error('Generation fehlt.');
          return send(`${path}/builds`, 'POST', { commit }, generation);
        }
        case 'builds.get': return send(`${apps}/${decimal(input.app)}/builds/${decimal(input.build)}`);
        case 'domains.list': return send(domains());
        case 'domains.managed': return send(domains(), 'POST', { kind: 'managed', slug: text(input.slug), zone: text(input.zone) });
        case 'domains.custom': return send(domains(), 'POST', { kind: 'custom', hostname: text(input.hostname) });
        case 'domains.verify': return send(`${domains()}/${decimal(input.domain)}/verify`, 'POST');
        case 'domains.remove': return send(`${domains()}/${decimal(input.domain)}`, 'DELETE');
        case 'domains.publish': {
          const result = await send(domains());
          if (result.status !== 200) return result;
          const mappings = asRecord(result.body).items;
          if (!Array.isArray(mappings)) throw new Error('Domain-Liste fehlt.');
          const mapping = mappings.map(asRecord).find(entry => entry.id === decimal(input.domain));
          if (!mapping) throw new Error('Domain fehlt.');
          const proof = asRecord(mapping.challenge);
          const name = text(proof.name);
          const value = text(proof.value);
          if (value.length > 255 || !name.endsWith('.test')) throw new Error('Lokale DNS-Proben verwenden eine .test-Domain.');
          dns.records.set(name, value);
          return { status: 200, method: 'TXT', path: name, body: { name, value } };
        }
        case 'identity.list': return send(work);
        case 'identity.account': return send(`${work}/service-accounts`, 'POST', { name: text(input.name) });
        case 'identity.provider': return send(`${work}/providers`, 'POST', { name: text(input.name) });
        case 'identity.binding': return send(`${work}/bindings`, 'POST', {
          serviceAccount: decimal(input.serviceAccount), provider: decimal(input.provider),
          repositoryOwnerId: decimal(input.repositoryOwnerId), repositoryId: decimal(input.repositoryId),
          subject: text(input.subject),
        });
        case 'identity.project-grant': return send(`${work}/bindings/${decimal(input.id)}/project`, 'PUT', {
          project: selected.project,
        });
        case 'identity.project-revoke': return send(`${work}/bindings/${decimal(input.id)}/project`, 'DELETE');
        case 'identity.disable': {
          const kind = text(input.kind);
          if (!['service-accounts', 'providers', 'bindings'].includes(kind)) throw new Error('Ungültige Identitätsressource.');
          return send(`${work}/${kind}/${decimal(input.id)}`, 'DELETE');
        }
        case 'storage.list': return send(`${workspace}/file-areas`);
        case 'storage.get': return send(`${workspace}/file-areas/${decimal(input.area)}`);
        case 'updates.read': return { status: 200, method: 'GET', path: '/internal/updates', body: await rollout.updates.snapshot() };
        case 'updates.apply': {
          try {
            await rollout.updates.apply(text(input.current), text(input.target), text(input.approval), 'demo-operator');
            return { status: 202, method: 'POST', path: '/internal/updates', body: { message: 'Der Demo-Rollout wurde angenommen.' } };
          } catch (error) {
            if (!(error instanceof UpdateConflict)) throw error;
            return { status: 412, method: 'POST', path: '/internal/updates', body: { message: 'Der freigegebene Stand hat sich geändert.' } };
          }
        }
        case 'mail.config': {
          const response = await delivery.config();
          const current = asRecord(await response.json());
          const settings = asRecord(current.settings);
          return { status: response.status, method: 'GET', path: '/v1/operator/config', body: { revision: current.revision, smtp: settings.smtp } };
        }
        case 'mail.save': {
          const existing = await delivery.config();
          if (!existing.ok) throw new Error('Mail settings are unavailable');
          const current = asRecord(await existing.json());
          if (typeof current.revision !== 'number' || current.revision !== input.revision) return { status: 412, method: 'PUT', path: '/v1/operator/config', body: { message: 'Die Konfiguration wurde bereits geändert.' } };
          const response = await delivery.config({ method: 'PUT', headers: { 'if-match': `"${current.revision}"`, 'content-type': 'application/json' },
            body: JSON.stringify({ ...asRecord(current.settings), smtp: { ...delivery.smtp, sender_name: text(input.sender_name) } }) });
          const body: unknown = await response.json();
          return { status: response.status, method: 'PUT', path: '/v1/operator/config', body };
        }
        case 'mail.send': {
          const idempotency_key = randomUUID().replaceAll('-', '');
          const response = await delivery.request('', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ idempotency_key, to: text(input.to), subject: 'Spitzli Cloud – SMTP-Demo', text: 'Diese Nachricht wurde über den zentralen Versand in Spitzli Core verarbeitet.' }) });
          const body: unknown = response.status === 202 ? await response.json() : { message: 'Verwende eine lokale Testadresse.' };
          return { status: response.status, method: 'POST', path: '/internal/v1/mail/demo/messages', body };
        }
        case 'mail.status': {
          if (typeof input.id !== 'string' || !/^[0-9a-f]{32}$/.test(input.id)) throw new Error('invalid mail id');
          const response = await delivery.request(`/${input.id}`);
          const body: unknown = await response.json();
          return { status: response.status, method: 'GET', path: '/internal/v1/mail/demo/messages/*', body };
        }
        case 'metrics.get': return { status: 200, method: 'CLI', path: 'server queue-metrics', body: metrics() };
        case 'test.isolation': {
          const other = workspaces.find(entry => entry.key !== selected.key);
          if (!other) throw new Error('Zweiter Workspace fehlt.');
          return send(`/v1/account/workspaces/${other.id}/projects`);
        }
        default: return { status: 404, method: 'POST', path: '/api/action', body: 'Unbekannte Aktion.' };
      }
    }
    const assetRoot = resolve(demoRoot, 'dist');
    const assets: Record<string, string> = { '/': 'index.html', '/demo.css': 'demo.css', '/demo.js': 'demo.js' };
    const demo = Bun.serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: 4096,
      async fetch(request, self) {
        const address = new URL(request.url);
        if (address.origin !== self.url.origin) return new Response(null, { status: 403 });
        if (request.method === 'GET') {
          if (address.pathname === '/api/demo') {
            return Response.json({ mailInbox: delivery.mailbox, workspaces: workspaces.map(({ key, name }) => ({ key, name })) },
              { headers: { 'cache-control': 'no-store' } });
          }
          const file = assets[address.pathname];
          if (file) return new Response(Bun.file(resolve(assetRoot, file)), { headers: {
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          } });
        }
        if (request.method === 'POST' && address.pathname === '/api/action') {
          if (request.headers.get('origin') !== self.url.origin) return new Response(null, { status: 403 });
          try {
            return Response.json(await action(asRecord(await request.json())), { headers: { 'cache-control': 'no-store' } });
          } catch {
            return Response.json({ status: 400, method: 'POST', path: '/api/action', body: 'Ungültige oder nicht verfügbare Demo-Aktion.' });
          }
        }
        return new Response(null, { status: 404 });
      },
    });
    return { origin: demo.url.origin, stop: async () => {
      try { await demo.stop(true); } finally { await delivery.stop(); await rollout.stop(); dns.stop(); }
    } };
  } catch (error) {
    await mail?.stop();
    await rollout.stop();
    dns.stop();
    throw error;
  }
}
