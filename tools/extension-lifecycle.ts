import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { asRecord } from '../tests/client';
import type { ExtensionContext } from './extension-evidence';

export async function extensionLifecycle(ctx: ExtensionContext, port: () => Promise<number>,
  until: (label: string, check: () => boolean | Promise<boolean>) => Promise<void>) {
  const standbyPort = await port();
  const nextHttp = await port();
  const nextOrigin = `http://127.0.0.1:${nextHttp}`;
  const descriptor = resolve('target/m5-project-status.bin');
  const manifest = resolve('examples/m5-project-status/manifest.yml');
  const config = resolve(ctx.dir, 'extension-lifecycle.yml');
  const nextManifest = resolve(ctx.dir, 'extension-0.1.1.yml');
  const nextConfig = resolve(ctx.dir, 'extension-0.1.1-config.yml');
  const providers = [['default', ctx.providerPort], ['standby', standbyPort]] as const;
  const credentials = providers.map(() => randomBytes(32).toString('hex'));
  const stanzas = providers.map(([instance, port], index) => {
    const token_file = `${instance}.token`;
    const token = credentials[index];
    assert(token);
    writeFileSync(resolve(ctx.dir, token_file), token, { mode: 0o600 });
    return { instance, endpoint: `http://127.0.0.1:${port}`, token_file };
  });
  const contents = await Bun.file(manifest).text();
  writeFileSync(nextManifest, `${contents}version: 0.1.1\n`);
  const configure = (path: string, manifest: string) => writeFileSync(path, JSON.stringify({
    extension: { manifest, descriptors: descriptor, providers: stanzas },
  }));
  configure(config, manifest);
  configure(nextConfig, nextManifest);
  const db = (sql: string) => ctx.run(['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', ctx.adminDsn, '-c', sql]);
  const auditCursor = db('SELECT max(id) FROM extension_audit');
  assert(/^\d+$/.test(auditCursor));
  const admin = (config: string, ...args: string[]) => ctx.run([ctx.server, '--config', config, 'extension', ...args], {
    ...ctx.base, CLOUD_ADMIN_DSN: ctx.adminDsn,
  });
  function reject(config: string, message: string, ...args: string[]) {
    const invalid = Bun.spawnSync([ctx.server, '--config', config, 'extension', ...args], {
      env: { ...ctx.env, ...ctx.base, CLOUD_ADMIN_DSN: ctx.adminDsn },
    });
    assert(invalid.exitCode !== 0 && invalid.stderr.toString().includes(message));
  }
  function watch(command: string[], env: Record<string, string>) {
    const child = Bun.spawn(command, { env: { ...ctx.env, ...env }, stdout: 'ignore', stderr: 'pipe' });
    ctx.services.add(child);
    let text = '';
    const captured = (async () => {
      const decoder = new TextDecoder();
      const reader = child.stderr.getReader();
      try {
        for (;;) {
          const bytes = await reader.read();
          if (bytes.done) break;
          text += decoder.decode(bytes.value, { stream: true });
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    })();
    return {
      text: () => text,
      async stop() {
        child.kill('SIGTERM');
        await child.exited;
        ctx.services.delete(child);
        await captured;
        return text;
      },
    };
  }
  function request(origin: string) {
    return fetch(`${origin}/v1/projects/${ctx.project}/extensions/example.projectstatus.v1/status`, {
      tls: { ca: ctx.ca }, headers: { authorization: `Bearer ${ctx.token}` },
    });
  }
  async function check(response: Response, status: number, value: string) {
    assert.equal(response.status, status);
    const result = asRecord(await response.json());
    assert.equal(status === 200 ? result.status : asRecord(result.failure).code, value);
    const id = response.headers.get('x-request-id');
    assert(id && /^[a-f0-9]{32}$/.test(id));
    return id;
  }

  const binary = ctx.run(['sha256sum', ctx.server]);
  admin(config, 'add-provider', 'standby');
  admin(config, 'add-provider', 'standby');
  admin(config, 'enable-provider', 'standby');
  admin(config, 'grant', ctx.project, 'developer-a');
  reject(config, 'drain or disable', 'remove-provider', 'default');
  const children = providers.map(([instance, port], index) => {
    const token = credentials[index];
    assert(token);
    return watch([resolve('target/debug/m5-project-status-provider')], {
      PROVIDER_LISTEN: `127.0.0.1:${port}`, PROVIDER_TOKEN: token,
      PROVIDER_STATUS: instance, PROVIDER_DELAY_MS: instance === 'default' ? '1500' : '0',
    });
  });
  const primary = children[0];
  const standby = children[1];
  assert(primary && standby);
  const before = watch([ctx.server, '--config', config], ctx.base);
  await ctx.ready();
  const inFlight = request(ctx.origin);
  await until('admitted primary extension read', () => primary.text().includes('project status read'));
  admin(config, 'drain-provider', 'default');
  const moved = await check(await request(ctx.origin), 200, 'standby');
  admin(config, 'remove-provider', 'default');
  const finished = await check(await inFlight, 200, 'default');
  await until('provider correlation across drain', () => standby.text().includes(moved) && primary.text().includes(finished));
  assert.equal(primary.text().split('\n').filter(line => line.includes('project status request received')).length, 1);
  if (ctx.env.SPITZLI_EXTENSION_SDK_ARCHIVE) {
    const { extensionSdkEvidence } = await import('./extension-sdk-evidence');
    await extensionSdkEvidence(ctx, ctx.env.SPITZLI_EXTENSION_SDK_ARCHIVE);
  }

  const after = watch([ctx.server, '--config', nextConfig], {
    ...ctx.base, CLOUD_HTTP_LISTEN: `127.0.0.1:${nextHttp}`, CLOUD_PUBLIC_ORIGIN: nextOrigin, CLOUD_GRPC_DISABLED: '1',
  });
  await until('successor extension Core', async () => (await fetch(`${nextOrigin}/healthz`)).ok);
  await check(await request(nextOrigin), 403, 'FAILURE_CODE_FORBIDDEN');
  const incompatible = resolve(ctx.dir, 'extension-incompatible.yml');
  const incompatibleConfig = resolve(ctx.dir, 'extension-incompatible-config.yml');
  writeFileSync(incompatible, `${contents.replace('example_projectstatus_v1_status', 'example_projectstatus_v1_incompatible')}version: 0.1.1\n`);
  configure(incompatibleConfig, incompatible);
  reject(incompatibleConfig, 'same descriptor, bindings and permission', 'upgrade', manifest, descriptor);
  admin(nextConfig, 'upgrade', manifest, descriptor);
  admin(nextConfig, 'upgrade', manifest, descriptor);
  await check(await request(nextOrigin), 200, 'standby');
  await check(await request(ctx.origin), 200, 'standby');
  admin(nextConfig, 'retire-version');
  await check(await request(nextOrigin), 403, 'FAILURE_CODE_FORBIDDEN');
  await check(await request(ctx.origin), 200, 'standby');
  reject(nextConfig, 'restore it explicitly', 'upgrade', manifest, descriptor);
  admin(nextConfig, 'restore-version');
  admin(config, 'retire-version');
  reject(nextConfig, 'keep at least one approved', 'retire-version');
  await check(await request(ctx.origin), 403, 'FAILURE_CODE_FORBIDDEN');
  await check(await request(nextOrigin), 200, 'standby');
  admin(config, 'restore-version');
  admin(config, 'restore-version');
  await check(await request(ctx.origin), 200, 'standby');
  admin(nextConfig, 'retire-version');
  admin(config, 'revoke', ctx.project, 'developer-a');
  await check(await request(ctx.origin), 403, 'FAILURE_CODE_FORBIDDEN');
  await check(await request(nextOrigin), 403, 'FAILURE_CODE_FORBIDDEN');

  const audit = db(`SELECT event || ':' || coalesce(provider_instance, '') FROM extension_audit WHERE id>${auditCursor} ORDER BY id`);
  assert.deepEqual(audit.split('\n'), [
    'provider_added:standby', 'provider_enabled:standby', 'granted:', 'provider_draining:default',
    'provider_removed:default', 'revision_approved:', 'revision_retired:', 'revision_restored:', 'revision_retired:',
    'revision_restored:', 'revision_retired:', 'revoked:',
  ]);
  const logs = await Promise.all([before.stop(), after.stop(), primary.stop(), standby.stop()]);
  for (const token of [...credentials, ctx.token]) assert(logs.every(log => !log.includes(token)));
  assert(logs[0].includes(moved) && logs[0].includes(finished));
  assert.equal(ctx.run(['sha256sum', ctx.server]), binary);
  console.log('sandbox: second extension provider, live drain, safe removal, compatible upgrade and rollback passed with the same Core binary');
}
