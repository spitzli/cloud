import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type Page } from 'playwright';
import { createConsole } from '../apps/console/server';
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
};

// Serves the real operator panel and Console on localhost so Chromium sends genuine Origin headers and __Host- cookies.
function serve(create: (origin: string, fetcher: Fetch) => (request: Request) => Promise<Response>, issuer: string, token: () => string) {
  const fetcher: Fetch = (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
    }
    if (url === `${issuer}/token`) return Promise.resolve(Response.json({ token_type: 'Bearer', access_token: token(), expires_in: 300 }));
    return fetch(url, init);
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
      const context = await browser!.newContext();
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
    const field = staff.page.getByLabel('statusLabel');
    assert.equal(await field.inputValue(), 'operator-panel');
    const stale = await staff.context.newPage();
    await stale.goto(operator.origin + '/plugins/default');
    await field.fill('browser-label');
    await staff.page.getByRole('button', { name: 'Einstellungen speichern' }).click();
    await heading(staff.page, 'Project status');
    assert.equal(await staff.page.getByLabel('statusLabel').inputValue(), 'browser-label');
    await shot(staff.page, 'operator-plugin-settings');
    await stale.getByLabel('statusLabel').fill('stale-browser');
    await stale.getByRole('button', { name: 'Einstellungen speichern' }).click();
    await stale.getByText('Die Konfiguration wurde bereits geändert.', { exact: false }).waitFor();
    await shot(stale, 'operator-stale-revision');

    if (ctx.identityOrganization) {
      const identityUrl = `${operator.origin}/identity?scope=${ctx.identityOrganization}`;
      await staff.page.goto(identityUrl);
      await heading(staff.page, 'Identität verwalten');
      const mfa = staff.page.getByRole('checkbox', { name: 'MFA verlangen', exact: true });
      assert.equal(await mfa.isChecked(), false);
      await stale.goto(identityUrl);
      await mfa.check();
      await staff.page.getByRole('button', { name: 'Speichern', exact: true }).click();
      await heading(staff.page, 'Identität verwalten');
      assert.equal(await mfa.isChecked(), true);
      await stale.getByRole('button', { name: 'Speichern', exact: true }).click();
      await stale.getByText('Die Einstellung wurde inzwischen geändert.', { exact: false }).waitFor();
      await staff.page.getByRole('button', { name: 'Standardeinstellung wiederherstellen' }).click();
      await heading(staff.page, 'Identität verwalten');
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
    await member.page.getByRole('button', { name: 'Abfragen' }).click();
    await member.page.getByText('browser-label', { exact: true }).waitFor();
    await shot(member.page, 'console-project-tool');
    await member.page.goto(`${customer.origin}/projects/${ctx.neighbor}/tools`);
    await member.page.getByText('keine Tools', { exact: false }).waitFor();

    consoleToken = ctx.outsider;
    const outsider = await session();
    await outsider.page.goto(`${customer.origin}/projects/${ctx.project}/tools`);
    await outsider.page.getByText('keine Tools', { exact: false }).waitFor();
    const hidden = await outsider.page.goto(`${customer.origin}/projects/${ctx.project}/tools/example.projectstatus.v1`);
    assert.equal(hidden?.status(), 404);
    await heading(outsider.page, 'Seite nicht gefunden');
    console.log('sandbox: browser checks passed for plugin settings, stale revision, denied staff, project tool and cross-workspace denial');
  } finally {
    await browser?.close();
    await Promise.all([operator.stop(), customer.stop()]);
  }
}
