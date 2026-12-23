// Compile the Kit page once. Existing Bun APIs render synchronously, including
// validation failures and edge redirects, without a second HTTP listener.
import { compile } from 'svelte/compiler';

const source = Bun.file(new URL('./src/routes/+page.svelte', import.meta.url));
const file = Bun.file(new URL('./src/generated/page.js', import.meta.url));
const page = compile(await source.text(), {
  filename: 'src/routes/+page.svelte',
  generate: 'server',
  css: 'external',
  dev: false,
});
if (page.warnings.length) throw Error(page.warnings.map((w) => w.message).join('\n'));
const content = '// Generated from src/routes/+page.svelte by bun generate.ts.\n' + page.js.code.trimEnd() + '\n';
if (process.argv.includes('--check')) {
  if (!(await file.exists()) || (await file.text()) !== content)
    throw Error('Stale Console shell. Run bun run --cwd apps/console/shell generate');
} else await Bun.write(file, content);
