import { createRequire } from 'node:module';
import { federation } from '@module-federation/vite';
import { build } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { dependencies } from './package.json';
import { releases } from './src/lib/lab';

const require = createRequire(import.meta.url);
await build({
  configFile: false,
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  resolve: { conditions: ['module', 'browser', 'production'] },
  plugins: [
    svelte(),
    {
      name: 'piral-app-codegen',
      load(id) {
        if (id.endsWith('/piral-core/app.codegen')) return require(id)();
      },
    },
  ],
  build: {
    outDir: 'artifacts',
    copyPublicDir: false,
    lib: {
      entry: {
        mount: 'entries/mount.ts',
        hybrid: 'entries/piral-mount.ts',
        luigi: 'entries/luigi.ts',
        'ilc-controls': 'entries/ilc-controls.ts',
        'ilc-backup': 'entries/ilc-backup.ts',
        'ilc-no-backup': 'entries/ilc-no-backup.ts',
        'piral-shell': 'entries/piral.tsx',
        piral: 'entries/piral-panel.tsx',
      },
      formats: ['es'],
      fileName: (_, name) => name + '.js',
    },
  },
});

const share = { singleton: true, import: false, requiredVersion: dependencies.svelte } as const;
for (const release of releases) {
  await build({
    configFile: false,
    base: '/artifacts/federation/' + release + '/',
    define: { __BACKUP_RELEASE__: JSON.stringify(release) },
    plugins: [
      svelte(),
      federation({
        name: 'backup_v' + release[0],
        filename: 'remoteEntry.js',
        dts: false,
        exposes: { './backup': './entries/federation.ts' },
        shared: { svelte: share, 'svelte/internal/client': share },
      }),
    ],
    build: {
      copyPublicDir: false,
      outDir: 'artifacts/federation/' + release,
      rolldownOptions: { input: { remote: 'entries/federation.ts' } },
    },
  });
}
