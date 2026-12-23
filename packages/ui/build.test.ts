import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPlugin } from './src/build';
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, UI_STYLES } from './src/styles';

test('builds a self-contained document with the pinned library and CSP hashes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spitzli-ui-test-'));
  try {
    const entry = join(directory, 'entry.js');
    await Bun.write(entry, 'globalThis.content = "Spitzli";');
    const plugin = await buildPlugin(entry);
    const script = plugin.html.slice(PLUGIN_DOCUMENT_PREFIX.length, -PLUGIN_DOCUMENT_SUFFIX.length);
    const metadata = JSON.parse(await Bun.file(new URL('./package.json', import.meta.url)).text()) as { version: string };

    expect(plugin.uiLibrary).toBe(metadata.version);
    expect(plugin.uiLibrary).toBe(UI_LIBRARY_VERSION);
    expect(plugin.html.startsWith(PLUGIN_DOCUMENT_PREFIX)).toBe(true);
    expect(plugin.html.endsWith(PLUGIN_DOCUMENT_SUFFIX)).toBe(true);
    expect(plugin.html).toContain(`<style>${UI_STYLES}</style>`);
    expect(plugin.html.match(/<\/script>/gi)).toHaveLength(1);
    expect(script).not.toContain('\r');
    expect(plugin.sha256).toBe(createHash('sha256').update(plugin.html).digest('hex'));
    expect(plugin.csp.scriptSha256).toBe(createHash('sha256').update(script).digest('base64'));
    expect(plugin.csp.styleSha256).toBe(createHash('sha256').update(UI_STYLES).digest('base64'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects inline script markers before writing a bundle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spitzli-ui-test-'));
  try {
    const entry = join(directory, 'entry.js');
    for (const marker of ['</ScRiPt>', '<!--<ScRiPt >']) {
      await Bun.write(entry, `globalThis.content = ${JSON.stringify(marker)};`);
      const error = await buildPlugin(entry).then(() => undefined, (reason: unknown) => reason);
      expect(error).toEqual(new Error('JavaScript entry contains an HTML script marker or NUL byte'));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the browser SDK separates project and panel contexts on the sandbox channel', async () => {
  const { chromium } = await import('playwright');
  const directory = await mkdtemp(join(tmpdir(), 'spitzli-ui-panel-'));
  const browser = await chromium.launch();
  try {
    const entry = join(directory, 'panel.ts');
    await Bun.write(entry, `
      import { connectPanelPlugin, connectPlugin } from ${JSON.stringify(join(import.meta.dir, "src/plugin.ts"))};
      const parent = "https://console.example.com";
      const channel = "p".repeat(43);
      const append = context => {
        const node = document.createElement("pre");
        node.textContent = JSON.stringify(context);
        document.body.append(node);
      };
      connectPanelPlugin(parent, channel, append);
      connectPlugin(parent, "j".repeat(43), append);
    `);
    const plugin = await buildPlugin(entry);
    const page = await browser.newPage();
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === 'https://ui.example.net') {
        return route.fulfill({ contentType: 'text/html', body: plugin.html });
      }
      if (url.origin !== 'https://console.example.com') return route.abort();
      return route.fulfill({ contentType: 'text/html', body: `
        <script>
          window.onmessage = event => {
            if (event.origin !== "null" || event.data.type !== "spitzli.ui.ready" || event.data.version !== 1) return;
            const port = event.ports[0];
            const panel = {type:"spitzli.ui.context", version:1, scope:"operator", locale:"de", plugin:"example.plugin", contribution:"status"};
            const project = {type:"spitzli.ui.context", version:1, project:{id:"9223372036854775807"}};
            if (event.data.channel === "p".repeat(43)) {
              for (const invalid of [project, {...panel,version:2}, {...panel,locale:"xx"}, {...panel,scope:"system"},
                {...panel,plugin:"../other"}, {...panel,contribution:" "}, {...panel,extra:"unexpected"}]) port.postMessage(invalid);
              port.postMessage(panel);
              port.postMessage({...panel,scope:"account",locale:"en"});
            }
            if (event.data.channel === "j".repeat(43)) {
              port.postMessage(panel);
              port.postMessage(project);
            }
          }
        </script>
        <iframe sandbox="allow-scripts" src="https://ui.example.net/"></iframe>
      ` });
    });
    await page.goto('https://console.example.com/');
    const frame = page.frames().find(frame => frame.url() === 'https://ui.example.net/');
    if (!frame) throw new Error('No sandbox frame');
    await frame.waitForFunction(() => document.body.innerText.includes('"scope":"account"')
      && document.body.innerText.includes('"project"'), undefined, { timeout: 3000 });
    const output = (await frame.locator('pre').allTextContents()).map(line => JSON.parse(line) as object);
    expect(output).toHaveLength(3);
    expect(output).toContainEqual({ scope: 'operator', locale: 'de', plugin: 'example.plugin', contribution: 'status' });
    expect(output).toContainEqual({ scope: 'account', locale: 'en', plugin: 'example.plugin', contribution: 'status' });
    expect(output).toContainEqual({ project: { id: '9223372036854775807' } });
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});
