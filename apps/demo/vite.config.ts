import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { isolatedPage } from '../../examples/ui-only-plugin/isolated-page.js';

export default defineConfig({
  envDir: false,
  plugins: [isolatedPage(), sveltekit({
    adapter: adapter({ pages: '.svelte-kit/demo' }),
    version: { name: 'demo', pollInterval: 0 },
    output: { bundleStrategy: 'inline' },
  })],
  server: { host: '127.0.0.1', strictPort: true },
});
