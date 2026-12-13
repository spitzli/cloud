import assert from 'node:assert/strict';
import { chromium } from 'playwright';

export async function demoUiEvidence(origin: string) {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const browserErrors: string[] = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    const expectText = async (value: string) => {
      await page.getByText(value, { exact: true }).filter({ visible: true }).first().waitFor();
    };
    const selectSection = async (name: string) => {
      await page.getByRole('navigation', { name: 'Testbereiche' }).getByRole('link', { name, exact: true }).click();
      await page.getByRole('heading', { name, exact: true }).waitFor();
    };
    const responseStatus = (status: number) => expectText(`HTTP ${status}`);
    await page.goto(origin);
    await expectText('leas-api');
    await page.getByRole('button', { name: 'Mandantentrennung prüfen' }).click();
    await responseStatus(404);
    await expectText('Mandantentrennung bestätigt. Der andere Workspace bleibt gesperrt.');

    await page.getByLabel('App-Name').fill('browser-test');
    await page.getByRole('button', { name: 'App erstellen' }).click();
    await responseStatus(202);
    await expectText('browser-test');
    await page.locator('form[data-action="builds.start"] select').selectOption({ label: 'leas-api' });
    await page.getByRole('button', { name: 'Testbuild starten' }).click();
    await expectText('Letzter Testbuild');
    for (let attempt = 0; attempt < 15; attempt++) {
      await page.getByRole('button', { name: 'Buildstatus abfragen' }).click();
      if (await page.getByText('Deployment angenommen', { exact: true }).isVisible()) break;
      await page.waitForTimeout(120);
    }
    await expectText('Deployment angenommen');

    await selectSection('Domains');
    await page.locator('#domain-app').selectOption({ label: 'leas-api' });
    await page.locator('input[name="slug"]').fill('leas-browser-test');
    await page.getByRole('button', { name: 'Reservieren' }).click();
    await expectText('leas-browser-test.spitzli.space');
    await page.getByLabel('Hostname').fill('leas-browser.example.test');
    await page.getByRole('button', { name: 'DNS-Prüfung vorbereiten' }).click();
    const custom = page.locator('.item').filter({ hasText: 'leas-browser.example.test' });
    await custom.getByText('DNS-Nachweis offen').waitFor();
    await custom.getByRole('button', { name: 'TXT lokal setzen' }).click();
    await expectText('TXT-Eintrag im lokalen DNS hinterlegt.');
    await custom.getByRole('button', { name: 'DNS prüfen' }).click();
    await custom.getByText('Routing und TLS offen').waitFor();
    const screenshot = process.env.SPITZLI_DEMO_SCREENSHOT;
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });

    await selectSection('Workload-IAM');
    await page.locator('form[data-action="identity.account"] input').fill('ci-browser');
    await page.getByRole('button', { name: 'Anlegen', exact: true }).click();
    await expectText('ci-browser');
    await page.locator('form[data-action="identity.provider"] input').fill('github-browser');
    await page.getByRole('button', { name: 'Trust anlegen' }).click();
    await expectText('github-browser');
    await page.getByRole('button', { name: 'Binding erstellen' }).click();
    await expectText('Aktives Impersonation-Binding');
    await page.getByRole('button', { name: 'Projekt-Leserechte zuweisen' }).click();
    await expectText('Aktiver Projektzugriff (apps.read)');
    await page.getByRole('button', { name: 'Projektzugriff widerrufen' }).click();
    await expectText('Projektzugriff widerrufen');
    await page.locator('.item').filter({ hasText: 'github-browser' }).getByRole('button', { name: 'Deaktivieren' }).click();
    await page.getByText('Projektzugriff widerrufen', { exact: true }).waitFor({ state: 'detached' });

    await selectSection('Dateibereiche');
    await expectText('Teamarchiv');
    await page.getByRole('button', { name: 'Bereich lesen' }).click();
    await responseStatus(200);
    await page.getByRole('combobox', { name: 'Workspace' }).selectOption('tim');
    await expectText('Medien');
    assert.equal(await page.getByText('Teamarchiv', { exact: true }).isVisible(), false);
    await selectSection('Updates');
    await expectText('Ein freigegebenes Update ist verfügbar.');
    await page.locator('#update-candidates').getByText(/Spitzli Core 0\.1\.0 → 0\.2\.0/).waitFor();
    page.once('dialog', dialog => { void dialog.dismiss(); });
    await page.getByRole('button', { name: 'Update starten', exact: true }).click();
    await expectText('Ein freigegebenes Update ist verfügbar.');
    page.once('dialog', dialog => { void dialog.accept(); });
    await page.getByRole('button', { name: 'Update starten', exact: true }).click();
    await responseStatus(202);
    await expectText('Die Demo-Installation ist aktuell.');
    await page.locator('#update-installed').getByText('0.2.0', { exact: true }).first().waitFor();
    const stale = await page.request.post(origin + '/api/action', { headers: { origin }, data: {
      action: 'updates.apply', workspace: 'tim', current: '1'.repeat(40), target: '2'.repeat(40), approval: '0'.repeat(64),
    } });
    assert.equal((await stale.json() as { status: number }).status, 412);
    await selectSection('E-Mail-Versand');
    await page.getByLabel('Absendername').fill('Spitzli Demo Test');
    await page.getByRole('button', { name: 'Profil speichern' }).click();
    await responseStatus(200);
    await page.getByRole('button', { name: 'Testmail senden' }).click();
    await responseStatus(202);
    await page.getByText('Vom Testpostfach angenommen', { exact: true }).waitFor({ timeout: 15_000 });
    const inbox = await page.getByRole('link', { name: 'Testpostfach öffnen' }).getAttribute('href');
    assert(inbox);
    const result = await fetch(new URL('/api/v1/messages', inbox)).then(response => response.json()) as { messages: { Subject: string, From: { Name: string } }[] };
    assert(result.messages.some(mail => mail.Subject === 'Spitzli Cloud – SMTP-Demo' && mail.From.Name === 'Spitzli Demo Test'));
    await selectSection('Betrieb');
    await expectText('Provisionierung');
    await page.getByRole('button', { name: 'Metriken aktualisieren' }).click();
    await responseStatus(200);
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual(browserErrors, []);
  } finally {
    await browser.close();
  }
}
