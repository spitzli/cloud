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
