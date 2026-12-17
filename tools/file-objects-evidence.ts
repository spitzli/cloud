import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { storageClient, StorageError, type FileArea } from '../packages/client/src/storage';
import { asRecord } from '../tests/client';
import { accountAudience, accountClient, type startIssuer } from '../tests/issuer';

type Context = {
  dir: string;
  server: string;
  adminDsn: string;
  base: Record<string, string>;
  issuer: ReturnType<typeof startIssuer>;
  port: () => Promise<number>;
  run: (command: string[], extra?: Record<string, string>, quiet?: boolean) => string;
  launch: (command: string[], env: Record<string, string>) => Promise<{ kill(signal: NodeJS.Signals): void; exited: Promise<number> }>;
  until: (label: string, check: () => boolean | Promise<boolean>) => Promise<void>;
};

function fixture(name: string) {
  const value = process.env[`FILE_FIXTURE_${name}`];
  if (!value) throw new Error(`Missing FILE_FIXTURE_${name}`);
  return value;
}

function checkStatus(status: number) {
  return (error: unknown) => error instanceof StorageError && error.status === status
    && /^[0-9a-f]{32}$/.test(error.requestId ?? "");
}

export async function testFileObjects(ctx: Context) {
  const secrets = resolve(ctx.dir, 'file-credentials');
  mkdirSync(secrets, { mode: 0o700 });
  copyFileSync(fixture('SSH_KEY'), resolve(secrets, 'box-key'));
  writeFileSync(resolve(secrets, 'objects-access'), fixture('KEY'), { mode: 0o600 });
  writeFileSync(resolve(secrets, 'objects-secret'), fixture('SECRET'), { mode: 0o600 });
  const seed = resolve(ctx.dir, 'files.yml');
  writeFileSync(seed, JSON.stringify({
    accounts: { audience: accountAudience, client_id: accountClient, userinfo_url: `${ctx.issuer.origin}/userinfo` },
    file_secret_dir: secrets,
    file_storage: {
      backends: {
        box: { backend: 'sftp', endpoint: fixture('SSH'), credentials: { box: { user: 'fixturea', key_file: 'box-key' } } },
        objects: {
          backend: 's3', endpoint: fixture('S3'), bucket: 'file-fixture', region: 'us-east-1',
          credentials: { objects: { access_key_file: 'objects-access', secret_key_file: 'objects-secret' } },
        },
      },
    },
  }), { mode: 0o600 });
  ctx.run([ctx.server, '--config', seed, 'config-import'], {
    CLOUD_CONFIG_DSN: ctx.adminDsn, CLOUD_CONFIG_STORAGE_HOSTS: '127.0.0.1',
  });

  async function core(port: number) {
    const url = `http://127.0.0.1:${port}`;
    const child = await ctx.launch([ctx.server, '--config', seed, 'api'], {
      ...ctx.base, CLOUD_HTTP_LISTEN: `127.0.0.1:${port}`, CLOUD_GRPC_DISABLED: '1',
    });
    await ctx.until('file API', async () => (await fetch(url + '/healthz')).ok);
    return { url, child };
  }
  const firstPort = await ctx.port();
  let first = await core(firstPort);
  const second = await core(await ctx.port());
  await ctx.launch([ctx.server, '--config', seed, 'file-cleanup-worker'], {
    CLOUD_WORKER_DSN: ctx.base.CLOUD_WORKER_DSN ?? '',
  });

  const alice = ctx.issuer.accountToken('file-owner');
  const bob = ctx.issuer.accountToken('file-stranger');
  const cliToken = resolve(ctx.dir, 'file-account-token');
  writeFileSync(cliToken, alice, { mode: 0o600 });
  const ensure = await fetch(first.url + '/v1/account/personal-workspace', {
    method: 'POST', headers: { authorization: `Bearer ${alice}` },
  });
  assert.equal(ensure.status, 200);
  const strangerWorkspace = await fetch(first.url + '/v1/account/personal-workspace', {
    method: 'POST', headers: { authorization: `Bearer ${bob}` },
  });
  assert.equal(strangerWorkspace.status, 200);
  await strangerWorkspace.body?.cancel();
  const workspace = asRecord(await ensure.json()).workspace;
  assert.equal(typeof workspace, 'string');
  if (typeof workspace !== 'string') throw new Error('Missing fixture workspace');

  for (const [instance, root] of [['box', '/files'], ['objects', '/api-files']] as const) {
    const registration = asRecord(JSON.parse(ctx.run([
      ctx.server, '--config', seed, 'register-file-area', workspace, instance, instance, root, instance, '12',
    ], { CLOUD_ADMIN_DSN: ctx.adminDsn })) as unknown);
    const area = registration.id;
    if (typeof area !== 'string') throw new Error('Missing fixture area');
    const scope: FileArea = { workspace, area };
    const storage = () => storageClient(first.url, { accessToken: () => alice });
    const replica = storageClient(second.url, { accessToken: () => alice });
    const stranger = storageClient(second.url, { accessToken: () => bob });
    const content = 'file content';
    const blob = new Blob([content]);
    const sha256 = createHash('sha256').update(content).digest('hex');
    const input = { name: 'Bericht ä.txt', sha256, idempotencyKey: `write-${instance}` };
    assert.deepEqual((await storage().list(scope)).items, []);
    const file = await storage().upload(scope, blob, input);
    assert.deepEqual(await replica.upload(scope, blob, input), file);
    await assert.rejects(replica.upload(scope, blob, { ...input, sha256: '0'.repeat(64) }), checkStatus(409));
    assert.deepEqual(await replica.get(scope, file.id), file);
    assert.equal(file.sha256, sha256);
    assert.equal(file.sizeBytes, '12');

    first.child.kill('SIGTERM');
    await first.child.exited;
    first = await core(firstPort);
    const download = await storage().download(scope, file.id);
    assert.match(download.headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''/);
    assert.equal(await download.text(), content);
    const destination = resolve(ctx.dir, `download-${instance}`);
    const cli = await ctx.launch([
      resolve('target/debug/spitzli'), '--endpoint', first.url, '--token-file', cliToken,
      'storage', 'download', '--workspace', workspace, '--area', area, file.id, destination,
    ], {});
    assert.equal(await cli.exited, 0);
    assert.equal(readFileSync(destination, 'utf8'), content);
    await assert.rejects(stranger.list(scope), checkStatus(404));
    await assert.rejects(stranger.get(scope, file.id), checkStatus(404));
    await assert.rejects(stranger.download(scope, file.id), checkStatus(404));
    await assert.rejects(stranger.upload(scope, blob, input), checkStatus(404));
    await assert.rejects(stranger.delete(scope, file.id), checkStatus(404));
    await assert.rejects(replica.upload(scope, blob, { ...input, idempotencyKey: `quota-${instance}` }), checkStatus(409));

    await replica.delete(scope, file.id);
    await assert.rejects(storage().download(scope, file.id), checkStatus(404));
    assert.deepEqual((await replica.list(scope)).items, []);
    await ctx.until(`confirmed cleanup for ${instance}`, () => {
      const row = ctx.run(['psql', '-XqAt', ctx.adminDsn, '-c', `SELECT state FROM file_objects WHERE id='${file.id}'`]);
      return row === 'purged';
    });
    await assert.rejects(storage().upload(scope, blob, {
      ...input, idempotencyKey: `bad-digest-${instance}`, sha256: '0'.repeat(64),
    }), checkStatus(400));
    assert.deepEqual((await storage().list(scope)).items, []);
  }
}
