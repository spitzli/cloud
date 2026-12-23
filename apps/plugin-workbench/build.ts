// The same +page.svelte is rendered by Kit at build time and by the browser
// under the workbench's self-only script CSP. No inline Kit bootstrap required.
import { compile } from 'svelte/compiler';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createBuilder } from 'vite';

const root = import.meta.dir;
const destination = join(root, process.env.WORKBENCH_OUT ?? 'build');
const builder = await createBuilder({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error' });
await builder.buildApp();
const result = await Bun.build({
  entrypoints: [join(root, 'src/client.ts')],
  target: 'browser',
  format: 'esm',
  minify: true,
  plugins: [
    {
      name: 'workbench-svelte',
      setup(plugin) {
        plugin.onLoad({ filter: /\.svelte$/ }, async ({ path }) => {
          const source = await readFile(path, 'utf8');
          const component = compile(source, { filename: path, generate: 'client', css: 'external' });
          return { contents: component.js.code, loader: 'js' };
        });
      },
    },
  ],
});
const [entry] = result.outputs;
if (!result.success || !entry || result.outputs.length !== 1)
  throw Error('Expected one browser workbench module');
await Bun.write(join(destination, 'panel.js'), entry);
