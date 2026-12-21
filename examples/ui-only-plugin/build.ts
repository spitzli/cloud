import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pluginDocument } from '@spitzli/ui/build';
import metadata from './plugin.json' with { type: 'json' };

const output = resolve(process.argv[2] ?? join(import.meta.dir, 'dist'));
const id = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
if (!id.test(metadata.id) || metadata.id.length > 64 ||
    !id.test(metadata.contribution) || metadata.contribution.length > 64 ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(metadata.version) ||
    metadata.version.length > 32 || !metadata.title || metadata.title.trim() !== metadata.title ||
    [...metadata.title].length > 80 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(metadata.title)) {
  throw new Error('Invalid UI plugin metadata in plugin.json');
}

const result = Bun.spawn([process.execPath, 'x', '--bun', '--no-install', 'vite', 'build'], {
  cwd: import.meta.dir, env: { ...process.env, NODE_ENV: 'production' }, stdout: 'inherit', stderr: 'inherit',
});
if (await result.exited !== 0) throw new Error('SvelteKit build failed');

// The SvelteKit hash router emits an inline SPA fallback. Only its bootstrap
// runs in the host's canonical single-script document. Keep the shared CSS.
const fallback = Bun.file(join(import.meta.dir, '.svelte-kit/plugin/plugin.html'));
let count = 0;
let code = '';
let unsupported = false;
new HTMLRewriter()
  .on('script', {
    element(tag) {
      count++;
      if (tag.hasAttribute('src') || tag.hasAttribute('type')) unsupported = true;
    },
    text(chunk) { code += chunk.text; },
  })
  .on('style, link[rel="stylesheet"]', { element() { unsupported = true; } })
  .transform(await fallback.text());
if (unsupported || count !== 1 || !code.trim()) {
  throw new Error('Expected one inline SvelteKit script and only shared @spitzli/ui styles');
}

// Kit mounts into the bootstrap script's parent. The Console's fixed document
// places the script immediately after the allowed root.
const plugin = pluginDocument('document.getElementById("spitzli-plugin").append(document.currentScript);\n' + code);
if (Buffer.byteLength(plugin.html) > 512 * 1024) throw new Error('UI plugin exceeds 512 KiB');

await mkdir(output, { recursive: true });
await Bun.write(join(output, 'index.html'), plugin.html);
await Bun.write(join(output, 'manifest.json'), JSON.stringify({
  schemaVersion: 1,
  id: metadata.id,
  version: metadata.version,
  uiLibrary: plugin.uiLibrary,
  contributions: [{
    id: metadata.contribution,
    slot: 'project_tools',
    type: 'page',
    title: metadata.title,
    artifact: { entry: 'index.html', sha256: plugin.sha256 },
  }],
}, null, 2) + '\n');
console.log(`Built UI-only plugin in ${output}`);
