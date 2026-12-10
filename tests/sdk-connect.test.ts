import { expect, test } from 'bun:test';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { OperationState } from '@spitzli/cloud/proto';
import { chromium } from 'playwright';
import { hasSandbox, image, project, setting } from './client';

test.skipIf(!hasSandbox || process.env.TEST_CONNECT !== '1')('Chromium uses the public Connect SDK for mutation, operation streaming and auth', async () => {
  const bundle = await Bun.build({ entrypoints: ['tests/connect-browser-client.ts'], target: 'browser', format: 'iife' });
  if (!bundle.success || !bundle.outputs[0]) throw new Error('Connect browser bundle failed');
  const cert = new X509Certificate(readFileSync(setting('TEST_CA')));
  const spki = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${spki}`] });
  try {
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    const origin = setting('TEST_ORIGIN');
    await page.context().grantPermissions(['local-network-access'], { origin });
    await page.route(`${origin}/sdk-connect-test`, route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>Cloud Connect SDK test</title>',
    }));
    await page.goto(`${origin}/sdk-connect-test`);
    await page.addScriptTag({ content: await bundle.outputs[0].text() });
    const output = await page.evaluate(async (args) => {
      const fixture = globalThis as typeof globalThis & {
        provisionWithConnect: typeof import('./connect-browser-client').provisionWithConnect;
      };
      return fixture.provisionWithConnect(args);
    }, {
      baseUrl: process.env.TEST_CONNECT_ORIGIN ?? origin,
      restOrigin: origin,
      token: setting('TEST_TOKEN'),
      outsiderToken: setting('TEST_OTHER_TOKEN'),
      project: project().value,
      key: `sdk-connect-${process.env.TEST_MODE ?? 'local'}`,
      image,
    });
    expect(output.state).toBe(OperationState.SUCCEEDED);
    expect(output.appReady).toBe(true);
    expect(output.denied).toBe(true);
    expect(output.restMatches).toBe(true);
    expect(output.grpcWebMatches).toBe(true);
    expect(output.cursors.length).toBeGreaterThan(0);
    expect(output.cursors).toEqual(output.cursors.map((_, index) => index + 1));
  } finally {
    await browser.close();
  }
}, 25_000);
