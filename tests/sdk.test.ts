import { test, expect } from 'bun:test';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { OperationState, ResourceState } from '@spitzli/cloud-client';
import { provision } from '../packages/client/examples/create';
import { apiHeaders, asRecord, hasSandbox, image, project, remote, request, setting } from './client';

test.skipIf(!hasSandbox)('native gRPC SDK works through TLS with product REST disabled', async () => {
  const { transport } = remote();
  try {
    const app = await provision(transport, project(), 'sdk-grpc');
    expect(app.state).toBe(ResourceState.READY);
    const response = await request(`/v1/projects/${project().value}/apps/${app.id?.value}`, { headers: apiHeaders() });
    expect(response.status).toBe(404);
  } finally {
    transport.close();
  }
}, 20_000);

test.skipIf(!hasSandbox)('Chromium uses WSS to mutate, disconnect, resume and wait with REST disabled', async () => {
  const bundle = await Bun.build({ entrypoints: ['tests/browser-client.ts'], target: 'browser', format: 'iife' });
  if (!bundle.success || !bundle.outputs[0]) throw new Error('browser bundle failed');
  const cert = new X509Certificate(readFileSync(setting('TEST_CA')));
  const spki = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const origin = setting('TEST_ORIGIN');
    await page.context().grantPermissions(['local-network-access'], { origin });
    await page.route(`${origin}/sdk-test`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Cloud SDK test</title>' }));
    await page.goto(`${origin}/sdk-test`);
    await page.addScriptTag({ content: await bundle.outputs[0].text() });
    const output = await page.evaluate(async ([origin, token, project, key, image]) => {
      const fixture = globalThis as typeof globalThis & {
        provisionInBrowser: typeof import('./browser-client').provisionInBrowser;
      };
      return fixture.provisionInBrowser(origin, token, project, key, image);
    }, [origin, setting('TEST_TOKEN'), project().value, `sdk-browser-${process.env.TEST_MODE ?? 'local'}`, image] as [string, string, string, string, string]);
    expect(output.state).toBe(OperationState.SUCCEEDED);
    expect(output.app.state).toBe(ResourceState.READY);
    expect(output.firstCursor).toBe(1);
    expect(output.cursors.length).toBeGreaterThan(0);
    expect(output.cursors[0]).toBe(2);
    const guards = await page.evaluate(async ({ origin, token, project }) => {
      const fixture = globalThis as typeof globalThis & {
        inspectSocketGuards: typeof import('./browser-client').inspectSocketGuards;
      };
      return fixture.inspectSocketGuards(origin, token, project);
    }, { origin, token: setting('TEST_OTHER_TOKEN'), project: project().value });
    expect(asRecord(asRecord(guards.malformed).error).code).toBe('FAILURE_CODE_INVALID_INPUT');
    expect(asRecord(asRecord(guards.denied).error).code).toBe('FAILURE_CODE_FORBIDDEN');
    expect([1006, 1009]).toContain(guards.code);
    expect(guards.reopened).toBe(false);
  } finally {
    await browser.close();
  }
}, 30_000);
