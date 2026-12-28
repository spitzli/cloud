import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, hasUnsafeInlineScript } from '@spitzli/ui/styles';
import metadata from './plugin.json' with { type: 'json' };

test('builds one self-contained project page with a matching release digest', async () => {
  const output = await mkdtemp(join(tmpdir(), 'spitzli-page-check-'));
  try {
    const build = Bun.spawn([process.execPath, join(import.meta.dir, 'build.ts'), output], {
      stdout: 'ignore', stderr: 'inherit',
    });
    expect(await build.exited).toBe(0);
    const html = await Bun.file(join(output, 'index.html')).text();
    const manifest: unknown = await Bun.file(join(output, 'manifest.json')).json();
    expect(manifest).toEqual({
      schemaVersion: 1, id: metadata.id, version: metadata.version, uiLibrary: UI_LIBRARY_VERSION,
      contributions: [{
        id: metadata.contribution, slot: 'project_tools', type: 'page', title: metadata.title,
        artifact: { entry: 'index.html', sha256: createHash('sha256').update(html).digest('hex') },
      }],
    });
    expect(html.startsWith(PLUGIN_DOCUMENT_PREFIX)).toBeTrue();
    expect(html.endsWith(PLUGIN_DOCUMENT_SUFFIX)).toBeTrue();
    const script = html.slice(PLUGIN_DOCUMENT_PREFIX.length, -PLUGIN_DOCUMENT_SUFFIX.length);
    expect(hasUnsafeInlineScript(script)).toBeFalse();
    expect(script).not.toContain('Synthetic project 42');
    expect(script).not.toContain('_app/version.json');
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}, 30000);
