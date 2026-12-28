import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const build = Bun.spawn([process.execPath, 'x', '--bun', '--no-install', 'vite', 'build'], {
  cwd: import.meta.dir, env: { ...process.env, NODE_ENV: 'production' }, stderr: 'inherit', stdout: 'inherit',
});
if (await build.exited !== 0) throw new Error('Demo build failed');

// Publish the three original assets only. Keep the Kit bootstrap at its
// original DOM position and serve its bytes externally under script-src self.
const dir = join(import.meta.dir, '.svelte-kit/demo');
const html = await Bun.file(join(dir, 'index.html')).text();
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
const script = scripts[0];
if (scripts.length !== 1 || !script?.[1]?.trim()) throw new Error('Expected one SvelteKit bootstrap');
const output = html.replace(script[0], '<script src="/demo.js" defer></script>');
if (/<style\b/i.test(output) || output.match(/<script\b/gi)?.length !== 1) {
  throw new Error('The local demo requires external scripts and styles');
}
const dist = join(import.meta.dir, 'dist');
await mkdir(dist, { recursive: true });
await Bun.write(join(dist, 'demo.js'), script[1]);
await Bun.write(join(dist, 'demo.css'), Bun.file(join(dir, 'demo.css')));
await Bun.write(join(dist, 'index.html'), output);
