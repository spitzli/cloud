import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.PLUGIN_UI_LAB_ORIGIN ?? 'http://127.0.0.1:41737';
const output = process.env.PLUGIN_UI_LAB_LIFECYCLE_OUTPUT;
const patched = process.env.PLUGIN_UI_LAB_EXPECT_LUIGI_CLEANUP === '1';
const browser = await chromium.launch();
const trials = [];
try {
  for (let trial = 1; trial <= 3; trial += 1) {
    const page = await browser.newPage();
    try {
      const session = await page.context().newCDPSession(page);
      const ready = page.locator('luigi-container [data-panel-version][aria-busy=false]');
      await page.goto(origin + '/?mode=luigi');
      await ready.waitFor();
      const samples = [];
      for (let cycle = 0; cycle <= 60; cycle += 1) {
        if ([0, 10, 30, 60].includes(cycle)) {
          await session.send('HeapProfiler.collectGarbage');
          const counters = await session.send('Memory.getDOMCounters');
          const registered = await registeredContainers();
          samples.push({ cycle, registered, ...counters });
          if (patched) assert.equal(registered, 1, 'Only the current container should be registered');
        }
        if (cycle === 60) break;
        await page.getByLabel('Projekt').selectOption('archiv');
        await page.locator('p.empty').waitFor();
        assert.equal(await page.locator('luigi-container, iframe').count(), 0);
        if (patched) {
          await page.waitForFunction(() => Reflect.get(globalThis, '__luigi_container_manager').container.length === 0);
        }
        await page.getByLabel('Projekt').selectOption('studio');
        await ready.waitFor();
      }
      async function registeredContainers(): Promise<number> {
        return page.evaluate(() => Reflect.get(globalThis, '__luigi_container_manager').container.length);
      }
      trials.push({ trial, samples });
      console.log(JSON.stringify({ trial, samples }));
    } finally {
      await page.close();
    }
  }
  if (output) await Bun.write(output, JSON.stringify({ patched, trials }, null, 2) + '\n');
} finally {
  await browser.close();
}
