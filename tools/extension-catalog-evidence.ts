import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, mkdtempSync, cpSync } from 'node:fs';
import { resolve } from 'node:path';
import { Server, ServerCredentials, type ServerUnaryCall, type sendUnaryData } from '@grpc/grpc-js';
import type { ExtensionContext } from './extension-evidence';

export async function extensionCatalogEvidence(ctx: ExtensionContext, port: () => Promise<number>,
  until: (label: string, check: () => boolean | Promise<boolean>) => Promise<void>) {
  const namespaces = ['catalog.alpha.v1', 'catalog.beta.v1'];
  const files = [];
  const providers: Server[] = [];
  const source = mkdtempSync(resolve('target/catalog-'));
  cpSync('contracts', resolve(source, 'contracts'), { recursive: true });
  const original = await Bun.file('examples/m5-project-status/manifest.yml').text();
  const proto = await Bun.file('examples/m5-project-status/example/projectstatus/v1/project_status.proto').text();
  for (const [index, namespace] of namespaces.entries()) {
    const directory = resolve(source, namespace);
    mkdirSync(directory);
    writeFileSync(resolve(directory, 'status.proto'), proto.replaceAll('example.projectstatus.v1', namespace));
    const descriptor = resolve(directory, 'descriptor.bin');
    ctx.run(['node_modules/.bin/buf', 'build', '--config', JSON.stringify({
      version: 'v2', modules: [{ path: resolve(source, 'contracts').slice(process.cwd().length + 1) }, { path: directory.slice(process.cwd().length + 1) }],
    }), '--path', resolve(directory, 'status.proto'), '--as-file-descriptor-set', '--exclude-imports', '-o', descriptor]);
    const digest = createHash('sha256').update(await Bun.file(descriptor).bytes()).digest('hex');
    const manifest = resolve(directory, 'manifest.yml');
    writeFileSync(manifest, original.replaceAll('example.projectstatus.v1', namespace)
      .replaceAll('example_projectstatus_v1', namespace.replaceAll('.', '_'))
      .replace(/^descriptor_sha256: .+$/m, 'descriptor_sha256: ' + digest));
    const credential = randomBytes(32).toString('hex');
    const tokenFile = resolve(directory, 'token');
    writeFileSync(tokenFile, credential, { mode: 0o600 });
    const provider = new Server();
    provider.addService({ read: {
      path: '/' + namespace + '.ProjectStatus/GetStatus',
      requestStream: false, responseStream: false,
      requestSerialize: (value: Buffer) => value, requestDeserialize: (value: Buffer) => value,
      responseSerialize: (value: Buffer) => value, responseDeserialize: (value: Buffer) => value,
    } }, { read(call: ServerUnaryCall<Buffer, Buffer>, callback: sendUnaryData<Buffer>) {
      assert.equal(call.metadata.get('authorization')[0], 'Bearer ' + credential);
      const value = Buffer.from('catalog-' + index);
      callback(null, Buffer.concat([Buffer.from([10, value.length]), value]));
    } });
    const address = await new Promise<number>((ok, fail) =>
      provider.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, address) => error ? fail(error) : ok(address)));
    providers.push(provider);
    files.push({ manifest, descriptors: descriptor, provider_endpoint: 'http://127.0.0.1:' + address, provider_token_file: tokenFile });
  }
  const config = resolve(ctx.dir, 'catalog.yml');
  writeFileSync(config, JSON.stringify({ extensions: files }));
  const admin = (namespace: string, ...args: string[]) => ctx.run([ctx.server, '--config', config,
    'extension', '--namespace', namespace, ...args], { ...ctx.base, CLOUD_ADMIN_DSN: ctx.adminDsn });
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const logs: Promise<string>[] = [];
  try {
    for (const [index, namespace] of namespaces.entries()) {
      admin(namespace, 'install');
      admin(namespace, 'enable-provider');
      admin(namespace, 'grant', index ? ctx.neighbor : ctx.project, 'developer-a');
    }
    const origins = [];
    for (let replica = 0; replica < 2; replica++) {
      const listen = await port();
      const child = Bun.spawn([ctx.server, '--config', config, 'api'], {
        env: { ...ctx.env, ...ctx.base, CLOUD_HTTP_LISTEN: '127.0.0.1:' + listen, CLOUD_GRPC_DISABLED: '1' },
        stdout: 'ignore', stderr: 'pipe',
      });
      ctx.services.add(child);
      children.push(child);
      logs.push(new Response(child.stderr).text());
      const origin = 'http://127.0.0.1:' + listen;
      await until('multi-extension replica', async () => (await fetch(origin + '/healthz')).ok);
      origins.push(origin);
    }
    const headers = { authorization: 'Bearer ' + ctx.token };
    for (const origin of origins) {
      for (const [index, project] of [ctx.project, ctx.neighbor].entries()) {
        const response = await fetch(origin + '/v1/projects/' + project + '/extensions', { headers });
        const catalog = await response.json() as { items: Array<{ namespace: string; path: string; release: { manifestSha256: string } }> };
        assert.deepEqual(catalog.items.map(item => item.namespace), [namespaces[index]]);
        const tool = catalog.items[0]!;
        const read = await fetch(origin + tool.path, { headers: { ...headers, 'if-match': '"' + tool.release.manifestSha256 + '"' } });
        assert.equal(read.status, 200);
        assert.deepEqual(await read.json(), { status: 'catalog-' + index });
      }
    }
    admin(namespaces[0]!, 'revoke', ctx.project, 'developer-a');
    for (const origin of origins) {
      const response = await fetch(origin + '/v1/projects/' + ctx.project + '/extensions', { headers });
      assert.deepEqual(await response.json(), { items: [] });
      const other = await fetch(origin + '/v1/projects/' + ctx.neighbor + '/extensions', { headers });
      assert.equal(((await other.json()) as { items: unknown[] }).items.length, 1);
    }
    console.log('sandbox: two plugin namespaces and two replicas preserve project grants and independent revocation');
  } finally {
    for (const child of children) child.kill('SIGTERM');
    await Promise.all(children.map(child => child.exited));
    for (const child of children) ctx.services.delete(child);
    await Promise.all(logs);
    for (const provider of providers) provider.forceShutdown();
  }
}
