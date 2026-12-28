import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chromium, type Browser, type Page } from 'playwright';
import { createConsole } from '../apps/console/server';
import { createOperator } from '../apps/operator/server';
import type { Fetch } from '../apps/console/auth';
import { accountClient } from '../tests/issuer';

type Context = {
  issuer: string;
  core: string;
  ca: string;
  operatorOrigin: string;
  staff: string;
  /** ID token of a fresh MFA staff login (step-up evidence). */
  staffIdToken: string;
  staffClient: string;
  org: string;
  customer: string;
  spec: Record<string, unknown>;
  sql(this: void, statement: string): string;
};

// Real Console and operator panel on localhost so Chromium sends genuine Origin headers and __Host- cookies.
function serve(create: (origin: string, fetcher: Fetch) => (request: Request) => Promise<Response>, issuer: string, token: string, forward: Fetch, idToken?: string) {
  const fetcher: Fetch = (url, init) => {
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return Promise.resolve(Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token` }));
    }
    if (url === `${issuer}/token`) {
      return Promise.resolve(Response.json({ token_type: 'Bearer', access_token: token, expires_in: 300, ...(idToken ? { id_token: idToken } : {}) }));
    }
    return forward(url, init);
  };
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler(request) });
  const origin = `http://localhost:${server.port}`;
  const handler = create(origin, fetcher);
  return { origin, stop: () => server.stop(true) };
}

// Customer console and operator panel flows for offerings and instances in Chromium.
export async function instancesBrowserEvidence(ctx: Context) {
  const tls: Fetch = (url, init) => fetch(url, { ...init, tls: { ca: ctx.ca } });
  const base = { issuer: ctx.issuer, bind: '127.0.0.1', port: 0, scopes: 'openid' };
  const customer = serve((origin, fetcher) => createConsole({ ...base, key: randomBytes(32), origin, coreOrigin: ctx.core,
    clientId: 'fixture-product-client', accounts: { clientId: accountClient, scopes: 'openid email' } }, fetcher), ctx.issuer, ctx.customer, tls);
  const operator = serve((origin, fetcher) => createOperator({ ...base, key: randomBytes(32), origin, coreOrigin: ctx.operatorOrigin,
    clientId: ctx.staffClient }, fetcher), ctx.issuer, ctx.staff, fetch, ctx.staffIdToken);
  const shots = process.env.SPITZLI_INSTANCES_SCREENSHOTS;
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
  const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
  const settle = (slug: string) => ctx.sql(`UPDATE instances SET state='ready',observed_generation=desired_generation WHERE slug='${slug}'`);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ args: ['--no-sandbox'] });
    const session = async (origin: string) => {
      const context = await browser!.newContext({ locale: 'de-DE' });
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      const page = await context.newPage();
      page.setDefaultTimeout(7500);
      return page;
    };

    // Customer: list, create from the catalog, settings, reveal once, regenerate.
    const owner = await session(customer.origin);
    await owner.goto(`${customer.origin}/account/sign-in`);
    await heading(owner, 'Mein Konto');
    await owner.goto(`${customer.origin}/account/organizations/${ctx.org}`);
    await owner.getByRole('link', { name: 'Instanzen', exact: true }).click();
    await heading(owner, 'Instanzen');
    await owner.getByRole('row', { name: /acme-prod/ }).getByText('Bereit').waitFor();
    await owner.getByRole('row', { name: /acme-prod/ }).getByText('Team Portal').waitFor();
    await shot(owner, 'console-instances');
    await owner.getByRole('link', { name: 'Instanz erstellen' }).click();
    await owner.getByLabel('Angebot').selectOption('pachtify');
    await owner.getByRole('button', { name: 'Felder anzeigen' }).click();
    await owner.getByLabel('Projekt').selectOption({ index: 1 });
    await owner.getByLabel('Kurzname').fill('acme-browser');
    await owner.getByLabel('Mandanten-ID').fill('3f2504e0-4f89-11d3-9a0c-0305e82c3301');
    const secretInput = owner.getByLabel('client_secret (geheim)');
    assert.equal(await secretInput.getAttribute('type'), 'password');
    await secretInput.fill('browser-client-secret');
    await shot(owner, 'console-create');
    await owner.getByRole('button', { name: 'Instanz erstellen' }).click();
    await heading(owner, 'acme-browser');
    await owner.getByText('Wird bereitgestellt').first().waitFor();
    const pause = owner.getByRole('button', { name: 'Aktualisierung pausieren' });
    await pause.click();
    await owner.getByRole('button', { name: 'Aktualisierung fortsetzen' }).click();
    await pause.waitFor();
    const detail = owner.url();
    assert.match(detail, /\/account\/organizations\/[0-9]+\/instances\/[0-9]+$/);
    assert(!(await owner.content()).includes('browser-client-secret'));
    settle('acme-browser');
    await owner.reload();
    assert.equal(await owner.locator('[data-refresh]').count(), 0, 'ready pages do not poll');
    await owner.getByRole('button', { name: 'Einstellungen bearbeiten' }).click();
    await owner.getByLabel('Mandanten-ID').fill('aaaaaaaa-4f89-11d3-9a0c-0305e82c3301');
    await owner.getByRole('button', { name: 'Änderungen anwenden' }).click();
    await owner.getByText('1 von 2 angewendet').waitFor();
    settle('acme-browser');
    await owner.reload();
    assert.equal(await owner.getByLabel('Mandanten-ID').inputValue(), 'aaaaaaaa-4f89-11d3-9a0c-0305e82c3301');
    await owner.getByRole('button', { name: 'Wert anzeigen', exact: true }).click();
    await owner.getByRole('button', { name: 'Jetzt anzeigen' }).click();
    await heading(owner, 'Geheimnis anzeigen');
    const revealed = await owner.getByLabel('breakglass').inputValue();
    assert.match(revealed, /^[A-Za-z0-9]{18}$/);
    await owner.getByRole('button', { name: 'Kopieren' }).click();
    await owner.getByRole('button', { name: 'Kopiert' }).waitFor();
    assert.equal(await owner.evaluate(() => navigator.clipboard.readText()), revealed);
    await shot(owner, 'console-reveal-once');
    await owner.goto(detail);
    await owner.getByText('bereits angezeigt').waitFor();
    assert.equal(await owner.getByText('Wert anzeigen').count(), 0, 'reveal-once is consumed');
    await owner.getByRole('button', { name: 'Neu erzeugen', exact: true }).first().click();
    await owner.getByRole('dialog').getByRole('button', { name: 'Neu erzeugen' }).click();
    await owner.getByRole('cell', { name: 'Neu erzeugt' }).waitFor();
    await owner.getByText('Noch nicht verfügbar').waitFor();
    settle('acme-browser');

    // Operator: rejected and accepted revisions, activation, filters and a reveal with a reason.
    const staff = await session(operator.origin);
    await staff.goto(`${operator.origin}/login`);
    await heading(staff, 'Installation einrichten');
    const operations = staff.locator('[data-nav-group="operator.operations"]');
    await operations.locator('summary').click();
    await operations.getByRole('link', { name: 'Angebote', exact: true }).click();
    await heading(staff, 'Angebote');
    await staff.getByRole('button', { name: 'Angebot bearbeiten' }).click();
    const drawer = staff.getByRole('dialog', { name: 'Angebot bearbeiten' });
    assert.equal(await drawer.getAttribute('data-mode'), 'drawer');
    assert.equal(await drawer.getByLabel('SaaS-Modus', { exact: false }).isChecked(), true);
    await drawer.getByRole('button', { name: 'Abbrechen' }).click();
    await staff.getByRole('button', { name: 'Revision hinzufügen', exact: true }).click();
    const editor = staff.getByRole('textbox', { name: 'Spezifikation (YAML oder JSON)' });
    await editor.click();
    await staff.keyboard.insertText('schema: 1\nfields: []\n');
    await staff.getByRole('button', { name: 'Revision prüfen und speichern' }).click();
    await staff.getByText('Core hat die Spezifikation abgelehnt').waitFor();
    assert.equal(await staff.locator('dialog[open] textarea[name="spec"]').inputValue(), 'schema: 1\nfields: []\n');
    await shot(staff, 'operator-revision-rejected');
    await editor.press('ControlOrMeta+a');
    await staff.keyboard.insertText(Bun.YAML.stringify(ctx.spec, null, 2));
    await staff.getByRole('button', { name: 'Revision prüfen und speichern' }).click();
    await staff.getByRole('row', { name: /^2 .*Entwurf/ }).getByRole('button', { name: 'Freigeben und aktivieren' }).click();
    assert.equal(await staff.getByRole('dialog').getAttribute('data-mode'), 'confirm');
    await staff.getByRole('dialog').getByRole('button', { name: 'Freigeben und aktivieren' }).click();
    await staff.getByRole('row', { name: /^2 .*Aktiv/ }).waitFor();
    await staff.getByText('Ja – neue Organisationen').waitFor();
    await staff.getByRole('cell', { name: '2 Stunden', exact: true }).waitFor();
    await shot(staff, 'operator-offerings');
    await operations.getByRole('link', { name: 'Instanzen', exact: true }).click();
    await heading(staff, 'Instanzen');
    await staff.getByLabel('Status').selectOption('ready');
    await staff.getByRole('button', { name: 'Filtern' }).click();
    await staff.getByRole('link', { name: 'acme-browser' }).click();
    await heading(staff, 'acme-browser');
    await staff.getByText('Mandanten-ID', { exact: true }).waitFor();
    await staff.getByText('aaaaaaaa-4f89-11d3-9a0c-0305e82c3301').waitFor();
    assert(!(await staff.content()).includes('browser-client-secret'));
    await staff.getByRole('button', { name: 'Mit Begründung anzeigen', exact: true }).click();
    await staff.getByText('Der Kunde sieht diesen Zugriff.').waitFor();
    await staff.getByRole('textbox', { name: 'Begründung', exact: true }).fill('browser support check');
    await shot(staff, 'operator-reveal-reason');
    await staff.getByRole('button', { name: 'Wert anzeigen' }).click();
    await heading(staff, 'Geheimnis anzeigen');
    assert.match(await staff.getByLabel('breakglass').inputValue(), /^[A-Za-z0-9]{18}$/);
    await staff.getByRole('link', { name: 'Zur Instanz' }).click();
    await staff.getByRole('cell', { name: /browser support check/ }).waitFor();

    // The customer sees the operator reveal, deletes with slug confirmation and cancels within the grace period.
    await owner.goto(detail);
    await owner.getByRole('cell', { name: 'Betreiber · Grund: browser support check' }).waitFor();
    await shot(owner, 'console-instance-detail');
    await owner.getByRole('button', { name: 'Instanz löschen', exact: true }).click();
    await owner.getByText(/Die Löschfrist beträgt 12 Stunden/).waitFor();
    await owner.getByLabel(/Zur Bestätigung/).fill('acme-browser');
    await owner.getByRole('button', { name: 'Endgültig löschen' }).click();
    await owner.getByText('Wird gelöscht').first().waitFor();
    await owner.getByText('Löschung ab', { exact: true }).waitFor();
    await shot(owner, 'console-instance-deleting');
    await owner.getByRole('button', { name: 'Löschung abbrechen' }).click();
    await owner.getByText('Wird aktualisiert').first().waitFor();
    assert.equal(await owner.getByRole('button', { name: 'Löschung abbrechen' }).count(), 0, 'deletion cancelled');
  } finally {
    await browser?.close();
    await customer.stop();
    await operator.stop();
  }
}
