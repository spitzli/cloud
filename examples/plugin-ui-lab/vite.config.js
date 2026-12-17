import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const luigiBundle = process.env.PLUGIN_UI_LAB_LUIGI_BUNDLE;

export default defineConfig({
  resolve: { alias: luigiBundle ? { '@luigi-project/container': luigiBundle } : {} },
  plugins: [sveltekit({ adapter: adapter({ pages: 'dist', assets: 'dist', fallback: 'index.html' }) })],
});
