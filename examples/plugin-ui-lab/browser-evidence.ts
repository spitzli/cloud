import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { modes } from './src/lib/lab';

const base = process.env.PLUGIN_UI_LAB_ORIGIN ?? 'http://127.0.0.1:41737';
const browser = await chromium.launch();
try {
  for (const mode of modes) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const remotes: string[] = [];
    page.on('response', response => {
      if (response.ok() && response.url().endsWith('/remoteEntry.js')) remotes.push(new URL(response.url()).pathname);
    });
    const path = mode.id === 'ilc' ? '/ilc/studio/1.0.0' : mode.id === 'piral' ? '/piral' : '/?mode=' + mode.id;
    try {
      const response = await page.goto(base + path);
      if (mode.id === 'ilc') {
        assert.match((await response?.text()) ?? '', /data-ilc-ssr[^>]+aria-busy="true"/);
      }
      const surface = page;
      const panel = surface.getByRole('region', { name: 'Backup-Plugin' });
      const heading = panel.getByRole('heading', { name: 'Backups für Studio' });
      await heading.waitFor();
      await surface.locator('[data-panel-version="1.0.0"][aria-busy="false"]').waitFor();
      const create = panel.getByRole('button', { name: 'Backup erstellen' });
      assert.equal(await page.locator('iframe').count(), 0);
      if (mode.id === 'luigi') {
        assert.match((await page.locator('luigi-container').evaluate(element => Reflect.get(element, 'viewurl'))) ?? '', /\/releases\/1\.0\.0\/luigi\.js$/);
      }
      const initial = await panel.getByRole('listitem').count();
      const created = page.waitForResponse(response => response.url().endsWith('/api/backups/studio') && response.status() === 201);
      await create.click();
      await created;
      await panel.getByRole('listitem').nth(initial).waitFor();
      await page.getByLabel('Plugin-Version').selectOption('2.0.0');
      await surface.locator('[data-panel-version="2.0.0"][aria-busy="false"]').waitFor();
      if (mode.id === 'luigi') {
        assert.match((await page.locator('luigi-container').evaluate(element => Reflect.get(element, 'viewurl'))) ?? '', /\/releases\/2\.0\.0\/luigi\.js$/);
      }
      await page.getByLabel('Projekt').selectOption('shop');
      await panel.getByRole('heading', { name: 'Backups für Shop' }).waitFor();
      await panel.getByText('Shop · Tagesstand').waitFor();
      assert.equal(await panel.getByText('Studio · Tagesstand').count(), 0);
      await page.getByLabel('Projekt').selectOption('archiv');
      await page.getByText('ist das Backup-Plugin nicht installiert.').waitFor();
      assert.equal(await page.locator('iframe, [data-panel-version]').count(), 0);
      assert.equal((await page.request.get(base + '/api/ui/archiv/2.0.0')).status(), 404);
      assert.equal((await page.request.get(base + '/api/backups/archiv')).status(), 404);
      await page.getByLabel('Projekt').selectOption('studio');
      await page.getByLabel('Plugin-Version').selectOption('1.0.0');
      await surface.locator('[data-panel-version="1.0.0"][aria-busy="false"]').waitFor();
      assert.equal(await panel.getByRole('listitem').count(), initial + 1);
      const screenshot = process.env.PLUGIN_UI_LAB_SCREENSHOT_DIR;
      if (screenshot) await page.screenshot({ path: screenshot + '/' + mode.id + '.png' });
      if (mode.id === 'federation') {
        assert(remotes.includes('/artifacts/federation/1.0.0/remoteEntry.js'));
        assert(remotes.includes('/artifacts/federation/2.0.0/remoteEntry.js'));
      }
      assert.deepEqual(errors, [], 'Browser errors');
      console.log(mode.label + ': Backup, Projektwechsel, fehlende Installation und Rollback geprüft');
    } catch (error) {
      if (errors.length) console.error(errors);
      throw error;
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
