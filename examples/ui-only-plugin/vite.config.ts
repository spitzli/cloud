import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { isolatedPage } from './isolated-page.js';
import metadata from './plugin.json' with { type: 'json' };

export default defineConfig({
  envDir: false,
  cacheDir: process.env.NODE_ENV === 'production' ? 'node_modules/.vite-release' : 'node_modules/.vite',
  plugins: [isolatedPage(), sveltekit({
    adapter: adapter({ pages: '.svelte-kit/plugin', fallback: 'plugin.html' }),
    version: { name: metadata.version, pollInterval: 0 },
    output: { bundleStrategy: 'inline' },
    router: { type: 'hash' },
  })],
  server: { host: '127.0.0.1', strictPort: true },
});
