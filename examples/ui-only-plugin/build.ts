import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { compile } from 'svelte/compiler';
import { buildPlugin } from '@spitzli/ui/build';

const output = process.argv[2] ?? join(import.meta.dir, 'dist');
const plugin = await buildPlugin(join(import.meta.dir, 'page.ts'), [{
  name: 'svelte',
  setup(build) {
    build.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
      const source = await Bun.file(path).text();
      const component = compile(source, { filename: path, generate: 'client', css: 'external' });
      if (component.css) throw new Error('Plugin pages use the shared @spitzli/ui stylesheet');
      return { contents: component.js.code, loader: 'js' };
    });
  },
}]);
await mkdir(output, { recursive: true });
await Bun.write(join(output, 'index.html'), plugin.html);
await Bun.write(join(output, 'manifest.json'), JSON.stringify({
  schemaVersion: 1,
  id: 'example.release-checklist',
  version: '0.1.0',
  uiLibrary: plugin.uiLibrary,
  contributions: [{
    id: 'release-checklist',
    slot: 'project_tools',
    type: 'page',
    title: 'Release checklist',
    artifact: { entry: 'index.html', sha256: plugin.sha256 },
  }],
}, null, 2) + '\n');
console.log(`Built UI-only plugin in ${output}`);
