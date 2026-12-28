import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { createConsole } from '../apps/console/server';
import { createPluginHost } from '../apps/console/plugin-host';
import { loadUiPlugins } from '../apps/console/plugin-registry';
import { createOperator } from '../apps/operator/server';
import type { Fetch } from '../apps/console/auth';

type Context = {
  issuer: string;
  core: string;
  operatorOrigin: string;
  project: string;
  neighbor: string;
  staff: string;
  staffClient: string;
  staffAudience: string;
  member: string;
  outsider: string;
  product: string;
  identityOrganization?: string;
  grant(this: void, enabled: boolean): void;
};

// Serves the real operator panel and Console on localhost so Chromium sends genuine Origin headers and __Host- cookies.
function serve(create: (origin: string, fetcher: Fetch) => (request: Request) => Promise<Response>, issuer: string, token: () => string, forward: Fetch = fetch) {
  const fetcher: Fetch = (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
    }
    if (url === `${issuer}/token`) return Promise.resolve(Response.json({ token_type: 'Bearer', access_token: token(), expires_in: 300 }));
    return forward(url, init);
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler(request) });
  const origin = `http://localhost:${server.port}`;
  const handler = create(origin, fetcher);
  return { origin, stop: () => server.stop(true) };
}

export async function pluginBrowserEvidence(ctx: Context) {
  let operatorToken = ctx.staff, consoleToken = ctx.member;
  const base = { issuer: ctx.issuer, bind: '127.0.0.1', port: 0 };
  const operator = serve((origin, fetcher) => createOperator({ ...base, key: randomBytes(32), origin, coreOrigin: ctx.operatorOrigin,
    clientId: ctx.staffClient, scopes: `openid audience:${ctx.staffAudience}` }, fetcher), ctx.issuer, () => operatorToken);
  const customer = serve((origin, fetcher) => createConsole({ ...base, key: randomBytes(32), origin, coreOrigin: ctx.core,
    clientId: 'fixture-product-client', scopes: 'openid' }, fetcher), ctx.issuer, () => consoleToken);
  let browser: Browser | undefined;
  const shots = process.env.SPITZLI_PLUGIN_UI_SCREENSHOTS;
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'] });
    const session = async () => {
      const context = await browser!.newContext({ locale: 'de-DE' });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      return { context, page };
    };
    const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true }).waitFor();

    const staff = await session();
    await staff.page.goto(operator.origin + '/plugins/default');
    await heading(staff.page, 'Spitzli Cloud Betrieb');
    await staff.page.getByRole('link', { name: 'Anmelden' }).click();
    await heading(staff.page, 'Installation einrichten');
    await staff.page.getByRole('link', { name: 'Project status' }).click();
    await heading(staff.page, 'Project status');
    await staff.page.getByRole('button', { name: 'Plugin bearbeiten' }).click();
    const field = staff.page.getByLabel('statusLabel');
    assert.equal(await field.inputValue(), 'operator-panel');
    const stale = await staff.context.newPage();
    await stale.goto(operator.origin + '/plugins/default');
    await field.fill('browser-label');
    await staff.page.getByRole('button', { name: 'Einstellungen speichern' }).click();
    await heading(staff.page, 'Project status');
    assert.equal(await staff.page.getByLabel('statusLabel').inputValue(), 'browser-label');
    await shot(staff.page, 'operator-plugin-settings');
    await stale.getByRole('button', { name: 'Plugin bearbeiten' }).click();
    await stale.getByLabel('statusLabel').fill('stale-browser');
    await stale.getByRole('button', { name: 'Einstellungen speichern' }).click();
    await stale.getByText('Die Konfiguration wurde bereits geändert.', { exact: false }).waitFor();
    await shot(stale, 'operator-stale-revision');

    if (ctx.identityOrganization) {
      const identityUrl = `${operator.origin}/identity?scope=${ctx.identityOrganization}`;
      await staff.page.goto(identityUrl);
      await heading(staff.page, 'Identität verwalten');
      await staff.page.locator('form.identity-settings').waitFor({state:'visible'});
      const mfa = staff.page.getByRole('checkbox', { name: 'MFA verlangen', exact: true });
      assert.equal(await mfa.isChecked(), false);
      await stale.goto(identityUrl);
      await stale.locator('form.identity-settings').waitFor({state:'visible'});
      await mfa.check();
      await staff.page.getByRole('button', { name: 'Speichern', exact: true }).click();
      await heading(staff.page, 'Identität verwalten');
      await staff.page.locator('form.identity-settings').waitFor({state:'visible'});
      assert.equal(await mfa.isChecked(), true);
      assert.equal(await staff.page.getByRole('dialog').count(), 0);
      await stale.getByRole('button', { name: 'Speichern', exact: true }).click();
      await stale.getByText('Die Einstellung wurde inzwischen geändert.', { exact: false }).waitFor();
      await staff.page.getByRole('button', { name: 'Standardeinstellung wiederherstellen' }).click();
      await staff.page.getByRole('dialog').getByRole('button', { name: 'Standardeinstellung wiederherstellen' }).click();
      await heading(staff.page, 'Identität verwalten');
      await staff.page.locator('form.identity-settings').waitFor({state:'visible'});
      assert.equal(await mfa.isChecked(), false);
    }

    operatorToken = ctx.product;
    const denied = await session();
    await denied.page.goto(operator.origin + '/');
    await denied.page.getByRole('link', { name: 'Anmelden' }).click();
    await denied.page.getByText('Dieses Konto hat keinen Zugriff auf die Installation.').waitFor();
    await denied.page.goto(operator.origin + '/plugins/default');
    await heading(denied.page, 'Spitzli Cloud Betrieb');

    const member = await session();
    await member.page.goto(`${customer.origin}/projects/${ctx.project}/tools`);
    await heading(member.page, 'Projekt-Tools');
    await member.page.getByRole('link', { name: 'Project status' }).click();
    await heading(member.page, 'Project status');
    const action = member.page.getByRole('button', { name: 'Abfragen' });
    const successfulRead = member.page.waitForResponse(response => response.url().includes('?release=') && response.ok());
    await action.click();
    assert.match((await successfulRead).headers()['x-request-id'] ?? '', /^[a-f0-9]{32}$/);
    await member.page.getByText('browser-label', { exact: true }).waitFor();
    await shot(member.page, 'console-project-tool');

    ctx.grant(false);
    try {
      const deniedRead = member.page.waitForResponse(response => response.url().includes('?release=') && response.status() === 404);
      await action.click();
      await deniedRead;
      await member.page.getByText('Zugriff oder Release hat sich geändert. Lade die Seite neu.').waitFor();
      assert.equal(await member.page.getByText('browser-label', { exact: true }).count(), 0);
      assert.equal(await action.isDisabled(), true);
    } finally {
      ctx.grant(true);
    }

    await member.page.reload();
    await heading(member.page, 'Project status');
    const pending = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    await member.page.route(url => url.searchParams.has('release'), async route => {
      try {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        pending.resolve();
        await deliver.promise;
        // The real Core responded for the old project. Its page has since been closed.
        await route.fulfill({ response }).catch(() => undefined);
        finished.resolve();
      } catch (error) {
        pending.reject(error);
        finished.reject(error);
      }
    }, { times: 1 });
    try {
      await action.click();
      await pending.promise;
      await member.page.goto(`${customer.origin}/projects/${ctx.neighbor}/tools`);
      await member.page.getByText('keine Tools', { exact: false }).waitFor();
    } finally {
      deliver.resolve();
    }
    await finished.promise;
    assert.equal(await member.page.getByText('browser-label', { exact: true }).count(), 0);

    consoleToken = ctx.outsider;
    const outsider = await session();
    await outsider.page.goto(`${customer.origin}/projects/${ctx.project}/tools`);
    await outsider.page.getByText('keine Tools', { exact: false }).waitFor();
    const hidden = await outsider.page.goto(`${customer.origin}/projects/${ctx.project}/tools/example.projectstatus.v1`);
    assert.equal(hidden?.status(), 404);
    await heading(outsider.page, 'Seite nicht gefunden');
    console.log('sandbox: declarative Core tool passed Chrome project navigation, open-tab grant revocation and cross-workspace denial');
  } finally {
    await browser?.close();
    await Promise.all([operator.stop(), customer.stop()]);
  }
}

export async function projectToolRollbackEvidence(ctx: {
  issuer: string;
  token: string;
  project: string;
  current: string;
  restore: string;
  ca: string;
  retire(this: void): void;
}) {
  let active = ctx.current;
  const customer = serve((origin, fetcher) => createConsole({
    bind: '127.0.0.1', port: 0, key: randomBytes(32), origin, issuer: ctx.issuer,
    coreOrigin: ctx.current, clientId: 'fixture-product-client', scopes: 'openid',
  }, fetcher), ctx.issuer, () => ctx.token, (raw, init) => {
    const url = new URL(raw);
    assert.equal(url.origin, ctx.current);
    return fetch(active + url.pathname + url.search, { ...init, tls: { ca: ctx.ca } });
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'] });
    const page = await browser.newPage({ locale: 'de-DE' });
    page.setDefaultTimeout(7500);
    await page.goto(`${customer.origin}/projects/${ctx.project}/tools/example.projectstatus.v1`);
    await page.getByText('0.1.2', { exact: true }).waitFor();
    const previous = page.getByRole('button', { name: 'Status aktualisieren' });
    await previous.click();
    await page.getByText('standby', { exact: true }).waitFor();

    ctx.retire();
    active = ctx.restore;
    const stale = page.waitForResponse(response => response.url().includes('?release=') && response.status() === 409);
    await previous.click();
    await stale;
    await page.getByText('Zugriff oder Release hat sich geändert. Lade die Seite neu.').waitFor();
    assert.equal(await page.getByText('standby', { exact: true }).count(), 0);

    await page.reload();
    await page.getByText('0.1.1', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Abfragen' }).click();
    await page.getByText('standby', { exact: true }).waitFor();
    console.log('sandbox: Chrome hid stale release results and invoked the restored project tool through Core');
  } finally {
    await browser?.close();
    await customer.stop();
  }
}

export async function pluginMicrofrontendEvidence(ctx: Pick<Context, 'issuer' | 'core' | 'project' | 'neighbor' | 'member' | 'outsider'> & {
  dir: string;
  revoke(this: void): () => void;
}) {
  const bundle = resolve(ctx.dir, 'ui-only-plugin');
  assert.equal(Bun.spawnSync([process.execPath, 'examples/ui-only-plugin/build.ts', bundle], { stderr: 'inherit' }).exitCode, 0);
  const manifest = resolve(bundle, 'manifest.json');
  const bytes = await Bun.file(manifest).bytes();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let render: (request: Request) => Response = () => new Response(null, { status: 404 });
  const assets = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => render(request) });
  const pluginOrigin = `http://127.0.0.1:${assets.port}`;
  let token = ctx.member;
  const customer = serve((origin, fetcher) => {
    const registry = loadUiPlugins({ origin: pluginOrigin, releases: [{ manifest, sha256, projects: [ctx.project, ctx.neighbor] }] }, ctx.dir, origin);
    assert(registry);
    render = createPluginHost(registry, origin);
    return createConsole({
      issuer: ctx.issuer, bind: '127.0.0.1', port: 0, key: randomBytes(32),
      origin, coreOrigin: ctx.core, clientId: 'fixture-product-client', scopes: 'openid', uiPlugins: registry,
    }, fetcher);
  }, ctx.issuer, () => token);
  let browser: Browser | undefined;
  let restore = () => {};
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'] });
    const suffix = '/tools/ui/example.release-checklist/release-checklist';
    const target = `${customer.origin}/projects/${ctx.project}${suffix}`;
    const signIn = async () => {
      const session = await browser!.newContext({ locale: 'de-DE' });
      const page = await session.newPage();
      page.setDefaultTimeout(7500);
      await page.goto(`${customer.origin}/projects/${ctx.project}/tools`);
      await page.getByRole('heading', { name: 'Projekt-Tools' }).waitFor();
      return page;
    };
    const member = await signIn();
    const violations: string[] = [];
    member.on('console', message => {
      if (/content security policy/i.test(message.text())) violations.push(message.text());
    });
    await member.getByRole('link', { name: 'Release checklist' }).click();
    const frame = member.frameLocator('#plugin-frame');
    await frame.getByText('Current project connected.', { exact: true }).waitFor();
    assert.equal(await member.locator('#plugin-frame').getAttribute('sandbox'), 'allow-scripts');
    const storageAccessible = await frame.locator('html').evaluate(() => {
      try { return typeof localStorage.length === 'number'; } catch { return false; }
    });
    assert.equal(storageAccessible, false);
    await frame.getByRole('checkbox', { name: 'Check the deployment configuration' }).check();
    await frame.getByText('1 of 3 complete', { exact: true }).waitFor();
    const reset = frame.getByRole('button', { name: 'Reset checklist' });
    assert.equal(await reset.evaluate(button => getComputedStyle(button).backgroundColor), 'rgb(23, 34, 35)');
    await reset.click();
    await frame.getByText('0 of 3 complete', { exact: true }).waitFor();
    assert.deepEqual(violations, []);
    const src = await member.locator('#plugin-frame').getAttribute('src');
    assert(src);
    const artifact = await fetch(src);
    assert.equal(artifact.status, 200);
    assert.equal(artifact.headers.get('set-cookie'), null);
    assert.match(artifact.headers.get('content-security-policy') ?? '', /connect-src 'none'.*sandbox allow-scripts$/);
    assert.equal((await fetch(new URL(src).origin + new URL(src).pathname)).status, 404);
    const stale = await member.evaluate(async () =>
      (await fetch(location.pathname + '/context?release=' + '0'.repeat(64))).status);
    assert.equal(stale, 404);
    assert.equal((await member.goto(`${customer.origin}/projects/${ctx.neighbor}${suffix}`))?.status(), 404);

    token = ctx.outsider;
    const outsider = await signIn();
    assert.equal(await outsider.getByRole('link', { name: 'Release checklist' }).count(), 0);
    assert.equal((await outsider.goto(target))?.status(), 404);

    await member.route(url => url.href.startsWith(`${target}/context?release=`), async route => {
      restore = ctx.revoke();
      await route.continue();
    }, { times: 1 });
    await member.goto(target);
    await member.getByText('Plugin-Zugriff konnte nicht bestätigt werden.', { exact: true }).waitFor();
    assert.equal(await member.locator('#plugin-frame').count(), 0);
    assert.equal((await member.goto(target))?.status(), 404);
    console.log('sandbox: UI-only plugin built, framed with opaque origin, scoped, interactive, and denied after Core revoke before handshake');
  } finally {
    restore();
    await browser?.close();
    await Promise.all([customer.stop(), assets.stop(true)]);
  }
}
