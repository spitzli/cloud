import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import type { ExtensionContext } from './extension-evidence';

export async function extensionSdkEvidence(ctx: ExtensionContext, archive: string) {
  const work = resolve(ctx.dir, 'sdk-consumer');
  const core = resolve(work, 'core');
  const extension = resolve(work, 'extension');
  mkdirSync(core, { recursive: true });
  mkdirSync(extension);
  ctx.run(['tar', '-xzf', resolve('target/spitzli-cloud-contracts.tar.gz'), '-C', core]);
  ctx.run(['tar', '-xzf', archive, '-C', extension]);
  for (const dir of [core, extension]) {
    const checksums = Bun.spawnSync(['sha256sum', '--quiet', '-c', 'SHA256SUMS'], { cwd: dir });
    assert.equal(checksums.exitCode, 0, 'archive checksum failed');
  }
  writeFileSync(resolve(work, 'package.json'), JSON.stringify({
    type: 'module',
    dependencies: {
      '@spitzli/cloud-client': 'file:./core/packages/client',
      '@spitzli/project-status-client': 'file:./extension/packages/project-status-client',
    },
    overrides: { '@spitzli/cloud-client': `file:${resolve(core, 'packages/client')}` },
  }));
  const install = Bun.spawnSync(['bun', 'install', '--offline', '--ignore-scripts'], { cwd: work, stderr: 'inherit' });
  assert.equal(install.exitCode, 0);

  const node = resolve(work, 'node.mjs');
  writeFileSync(node, `
    import { strict as assert } from 'node:assert';
    import { readFileSync } from 'node:fs';
    import { projectId } from '@spitzli/cloud-client';
    import { grpcTransport } from '@spitzli/cloud-client/node';
    import { projectStatus } from '@spitzli/project-status-client';
    const transport = grpcTransport({ target: process.env.TEST_GRPC_TLS,
      rootCertificate: readFileSync(process.env.TEST_CA), accessToken: () => process.env.TEST_TOKEN });
    try { assert.equal((await projectStatus(transport).get(projectId(process.env.TEST_PROJECT))).status, 'standby'); }
    finally { transport.close(); }
  `);
  const process = Bun.spawn(['node', node], { cwd: work, env: { ...ctx.env, TEST_GRPC_TLS: ctx.grpcTarget,
    TEST_CA: ctx.caPath, TEST_TOKEN: ctx.token, TEST_PROJECT: ctx.project }, stderr: 'inherit', stdout: 'ignore' });
  ctx.services.add(process);
  const exit = await process.exited;
  ctx.services.delete(process);
  assert.equal(exit, 0, 'standalone Node SDK call did not succeed');

  const browserScript = resolve(work, 'browser.ts');
  writeFileSync(browserScript, `
    import { projectId } from '@spitzli/cloud-client';
    import { connectBrowser } from '@spitzli/cloud-client/browser';
    import { projectStatus } from '@spitzli/project-status-client';
    async function readProject(token: string, project: string) {
      const transport = await connectBrowser(token);
      try { return (await projectStatus(transport).get(projectId(project))).status; }
      finally { transport.close(); }
    }
    Object.assign(globalThis, { readProject });
  `);
  const build = await Bun.build({ entrypoints: [browserScript], format: 'iife', target: 'browser' });
  const script = build.outputs[0];
  assert(build.success && script);
  const cert = new X509Certificate(readFileSync(resolve(ctx.dir, 'cert.pem')));
  const spki = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    await page.context().grantPermissions(['local-network-access'], { origin: ctx.origin });
    const url = `${ctx.origin}/extension-sdk-test`;
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Extension SDK test</title>' }));
    await page.goto(url);
    await page.addScriptTag({ content: await script.text() });
    const status = await page.evaluate(async ({ token, project }) => {
      const runtime = globalThis as typeof globalThis & { readProject(token: string, project: string): Promise<string> };
      return runtime.readProject(token, project);
    }, { token: ctx.token, project: ctx.project });
    assert.equal(status, 'standby', 'standalone browser SDK call did not succeed');
  } finally {
    await browser.close();
  }
  console.log('sandbox: released-style SDK installed from separate archives and verified over Node gRPC and Chromium WSS');
}
