import { defineConfig } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';

// Also emit a Kit server for hosts using RequestEvent.platform. The existing
// Bun controllers use the synchronous renderer from this same page.
export default defineConfig({
  envDir: false,
  plugins: [
    sveltekit({
      adapter: {
        name: 'spitzli-bun-shell',
        adapt(builder) {
          builder.writeServer('build/server');
          builder.generateServerInstance('build/shell.js', { serverDirectory: 'build/server' });
          return Promise.resolve();
        },
      },
    }),
  ],
});
