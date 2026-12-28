import { resolve } from 'node:path';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const stage = process.env.WORKBENCH_OUT;
if (stage && !/^\.workbench-[A-Za-z0-9_-]+\/assets$/.test(stage)) throw Error('Invalid workbench staging path');
const destination = resolve(import.meta.dirname, stage ?? 'build');
export default defineConfig({
  envDir: false,
  cacheDir: process.env.WORKBENCH_OUT ? destination + '-cache' : undefined,
  plugins: [
    sveltekit({
      outDir: process.env.WORKBENCH_OUT ? destination + '-kit' : '.svelte-kit',
      adapter: adapter({ pages: destination, assets: destination }),
      output: { bundleStrategy: 'inline' },
    }),
  ],
});
