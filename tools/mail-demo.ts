import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { startMailRelay } from '../apps/mail-relay/server';

type Env = Record<string, string>;
type Runtime = {
  dir: string; server: string; adminDsn: string;
  port: () => Promise<number>;
  run: (cmd: string[], env?: Env, quiet?: boolean) => string;
  launch: (cmd: string[], env: Env) => Promise<{ kill(signal?: 'SIGTERM'): void }>;
  until: (label: string, check: () => Promise<boolean>) => Promise<void>;
};

export async function startMailDemo(ctx: Runtime, zitadel?: { network: string; tls: { certificateFile: string; keyFile: string } }, installationSettings: Record<string, unknown> = {}) {
  const id = randomBytes(6).toString('hex');
  const container = 'spitzli-mailpit-' + id;
  const dir = resolve(ctx.dir, 'mail-' + id);
  mkdirSync(dir, { mode: 0o700 });
  const write = (name: string, value: string) => {
    const path = resolve(dir, name);
    writeFileSync(path, value, { mode: 0o600 });
    return path;
  };
  const configToken = randomBytes(32).toString('hex');
  const operatorFile = write('operator-token', configToken);
  const demoToken = randomBytes(32).toString('hex');
  const clientToken = write('zitadel-token', randomBytes(32).toString('hex'));
  write('demo-token', demoToken);
  write('queue-key', randomBytes(32).toString('hex'));
  const sender = 'noreply@spitzli.test';
  const configDsn = new URL(ctx.adminDsn), mailDsn = new URL(ctx.adminDsn);
  configDsn.username = 'sandbox_mail_config'; configDsn.password = randomBytes(24).toString('hex');
  mailDsn.username = 'spitzli_mail'; mailDsn.password = randomBytes(24).toString('hex');
  const test = !zitadel && process.argv.includes('--test');
  const mixedDsn = new URL(ctx.adminDsn);
  mixedDsn.username = 'sandbox_mail_mixed'; mixedDsn.password = randomBytes(24).toString('hex');
  const db = new Bun.SQL(ctx.adminDsn);
  try {
    await db.unsafe(`CREATE ROLE sandbox_mail_config LOGIN PASSWORD '${configDsn.password}';
      ALTER ROLE spitzli_mail LOGIN PASSWORD '${mailDsn.password}';
      GRANT USAGE ON SCHEMA public TO sandbox_mail_config;
      GRANT SELECT ON cloud_schema,installation_config TO sandbox_mail_config;
      GRANT EXECUTE ON FUNCTION save_installation_config(bigint,jsonb,jsonb,text,text,text[]),bound_file_destinations() TO sandbox_mail_config;`);
    if (test) await db.unsafe(`CREATE ROLE sandbox_mail_mixed LOGIN PASSWORD '${mixedDsn.password}' IN ROLE spitzli_mail, spitzli_api;`);
  } finally { await db.close(); }

  const cleanups: (() => void | Promise<void>)[] = [];
  async function stop() {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch { /* Continue tearing down the fixture. */ }
    }
  }
  try {
    ctx.run(['docker', 'run', '--detach', '--rm', '--name', container, '-p', '127.0.0.1::8025',
      '-p', '127.0.0.1::1025', 'axllent/mailpit:v1.27.11']);
    cleanups.push(() => { ctx.run(['docker', 'stop', '-t', '2', container]); });
    const mailbox = `http://${ctx.run(['docker', 'port', container, '8025/tcp']).trim()}`;
    const socket = new URL(`smtp://${ctx.run(['docker', 'port', container, '1025/tcp']).trim()}`);
    const portNumber = Number(socket.port);
    const configPort = await ctx.port();
    const mailPort = await ctx.port();
    const origin = `http://127.0.0.1:${mailPort}`;
    const configOrigin = `http://127.0.0.1:${configPort}`;
    const smtp = { host: '127.0.0.1', port: portNumber, tls: 'local_plain', sender_address: sender,
      sender_name: 'Spitzli Cloud Demo' };
    const demoManifest = JSON.stringify({ name: 'demo', version: '1.0.0', kind: 'extension', mail: { mode: 'core', required: true } });
    const manifest = write('demo-mail-plugin.yml', demoManifest);
    const yaml = write('mail.json', JSON.stringify({ ...installationSettings, smtp, mail_runtime: {
      secret_dir: dir, queue_key_ref: 'queue-key', smtp_credentials: test ? ['upstream-fixture'] : [], smtp_endpoints: [socket.host], allow_local_plain: true,
      callers: {
        demo: { credential_ref: 'demo-token', sender_address: sender, recipient_domains: ['spitzli.test', 'example.test'], per_minute: 20,
          plugin: { manifest, sha256: createHash('sha256').update(demoManifest).digest('hex') } },
        zitadel: { credential_ref: 'zitadel-token', sender_address: sender, recipient_domains: ['spitzli.test', 'example.test', 'pachtify.test'], per_minute: 20 },
      },
    }}));
    const configEnv = { CLOUD_CONFIG_DSN: configDsn.href, CLOUD_CONFIG_LISTEN: `127.0.0.1:${configPort}`, CLOUD_CONFIG_TOKEN_FILE: operatorFile, CLOUD_CONFIG_STORAGE_HOSTS: '127.0.0.1,objects.example.test' };
    ctx.run([ctx.server,'--config',yaml,'config-import'], configEnv, true);
    const admin = await ctx.launch([ctx.server,'config-serve'], configEnv);
    cleanups.push(() => admin.kill('SIGTERM'));
    if (test) {
      for (const invalid of [ctx.adminDsn, mixedDsn.href]) {
        const rejected = Bun.spawn([ctx.server,'--config',yaml,'mail-serve'], {
          env: { ...process.env, CLOUD_MAIL_DSN: invalid, CLOUD_MAIL_LISTEN: `127.0.0.1:${await ctx.port()}` },
          stdout: 'ignore', stderr: 'ignore', timeout: 5000,
        });
        if (await rejected.exited !== 1) throw new Error('Mail service accepted an incompatible database role');
      }
    }
    const worker = await ctx.launch([ctx.server,'--config',yaml,'mail-serve'], { CLOUD_MAIL_DSN:mailDsn.href, CLOUD_MAIL_LISTEN:`127.0.0.1:${mailPort}` });
    cleanups.push(() => worker.kill('SIGTERM'));
    const configRequest = (options?: RequestInit) => fetch(configOrigin + '/v1/operator/config', {
      ...options, headers: { authorization: `Bearer ${configToken}`, ...options?.headers },
    });
    await ctx.until('mail demo configuration', async () => (await configRequest()).ok);
    await ctx.until('mail demo worker', async () => (await fetch(origin + '/healthz')).ok);
    await ctx.until('mail demo inbox', async () => (await fetch(mailbox)).ok);
    let smtpAccess: {host: string, user:string, password:string} | undefined;
    if (zitadel) {
      const socketDir = mkdtempSync(resolve(tmpdir(), 'spitzli-smtp-'));
      const listener = resolve(socketDir, 'relay.sock');
      cleanups.push(() => { rmSync(socketDir, { recursive: true, force: true }); });
      const password = randomBytes(32).toString('hex');
      const passwordFile = write('smtp-password',password);
      const relay = await startMailRelay({host:'127.0.0.1',port:0,unix:listener,tls:zitadel.tls,apiOrigin:origin,caller:'zitadel',
        sender,username:'zitadel',apiTokenFile:clientToken,passwordFile});
      cleanups.push(relay.stop);
      chmodSync(listener, 0o600);
      const proxy = 'spitzli-smtp-forward-' + id;
      const proxyConfig = write('smtp-nginx.conf', 'pid /tmp/nginx.pid; error_log stderr; events {} stream { server { listen 1025; proxy_pass unix:/relay/relay.sock; } }');
      ctx.run(['docker','run','--detach','--rm','--name',proxy,'--network',zitadel.network,'--network-alias','core-mail',
        '--user',String(process.getuid?.() ?? 1000),'--cap-drop','ALL','--security-opt','no-new-privileges',
        '--mount',`type=bind,src=${socketDir},dst=/relay,readonly`,
        '--mount',`type=bind,src=${proxyConfig},dst=/etc/nginx/nginx.conf,readonly`,
        '--entrypoint','/usr/sbin/nginx','nginx:1.28-alpine','-g','daemon off;']);
      cleanups.push(() => { ctx.run(['docker','stop','-t','2',proxy]); });
      smtpAccess = {host:'core-mail:1025',user:'zitadel',password};
    }
    const path = '/internal/v1/mail/demo/messages';
    const request = (suffix = '', options?: RequestInit) => fetch(origin + path + suffix, {
      ...options, headers: { authorization:`Bearer ${demoToken}`, ...options?.headers },
    });
    if (test) {
      const testMessage = { idempotency_key: randomBytes(16).toString('hex'), to: 'replay@spitzli.test', subject: 'Demo replay fixture', text: 'Mail submission replay.' };
      const send = (payload: object) => request('', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const edit = async (smtp: object) => {
        const current = await configRequest().then(reply => reply.json()) as { revision: number; settings: Record<string, unknown> };
        const saved = await configRequest({ method: 'PUT', headers: { 'if-match': `"${current.revision}"`, 'content-type': 'application/json' },
          body: JSON.stringify({ ...current.settings, smtp }) });
        if (!saved.ok) throw new Error(`Mail fixture configuration failed (${saved.status})`);
      };
      await edit({ ...smtp, tls: 'starttls', credential_ref: 'upstream-fixture' });
      if ((await send(testMessage)).status !== 503) throw new Error('Mail admission accepted a missing upstream secret');
      write('upstream-fixture', '{"username":"fixture"}');
      if ((await send(testMessage)).status !== 503) throw new Error('Mail admission accepted an invalid upstream secret');
      await edit(smtp);
      const invalid = await send({ ...testMessage, to: 'forbidden@example.invalid' });
      if (invalid.status !== 403) throw new Error('Mail grant accepted a forbidden recipient');
      const unauthenticated = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(testMessage) });
      if (unauthenticated.status !== 401) throw new Error('Mail admission accepted an anonymous client');
      const [first, second] = await Promise.all([send(testMessage), send(testMessage)]);
      if (first.status !== 202 || second.status !== 202) throw new Error('Mail replay was not admitted');
      const message = (await first.json() as { id: string }).id;
      if ((await second.json() as { id: string }).id !== message ||
          (await send({ ...testMessage, subject: 'Changed fixture' })).status !== 409) {
        throw new Error('Mail idempotency did not enforce the original request');
      }
      const wrongCaller = await fetch(new URL(`/internal/v1/mail/zitadel/messages/${message}`, origin), {
        headers: { authorization: `Bearer ${demoToken}` },
      });
      if (wrongCaller.status !== 401) throw new Error('Mail status crossed caller identities');
      await ctx.until('deduplicated Core mail', async () => {
        const state = await request(`/${message}`);
        if (!state.ok || (await state.json() as { state: string }).state !== 'accepted') return false;
        const delivered = await fetch(new URL('/api/v1/messages', mailbox)).then(reply => reply.json()) as { messages: { Subject: string }[] };
        return delivered.messages.filter(mail => mail.Subject === testMessage.subject).length === 1;
      });
    }
    return { mailbox, config: configRequest, request, smtpAccess, smtp, stop, origin, sender };
  } catch (error) {
    await stop();
    throw error;
  }
}
