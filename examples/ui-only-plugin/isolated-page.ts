import type { Plugin } from 'vite';

// The Console pins a self-contained release. In Kit 3.5.2 an inline app still
// polls version.json on focus and the route announcer uses a style attribute.
// Adapt these two runtime modules in memory. Keep the opaque frame's CSP intact.
export function isolatedPage(): Plugin {
  return {
    name: 'spitzli-isolated-page',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/@sveltejs/kit/src/runtime/app/state/client.svelte.js')) {
        const check = 'async check() {\n\t\tif (DEV) return false;';
        if (!code.includes(check)) this.error('Review SvelteKit inline version checks before upgrading');
        return { code: code.replace(check, 'async check() {\n\t\tif (DEV || !__SVELTEKIT_APP_VERSION_CHECKS_ENABLED__) return false;'), map: null };
      }
      if (id.endsWith('/@sveltejs/kit/src/runtime/components/root.svelte')) {
        const style = /style="(position: absolute; [^"]+)"/;
        if (!code.includes('id="svelte-announcer"') || !style.test(code)) {
          this.error('Review SvelteKit announcer markup before upgrading');
        }
        // Preserve the live region and apply its original offscreen layout
        // through a Svelte attachment rather than an inline style attribute.
        return { code: code.replace(style, '{@attach (node) => { node.style.cssText = "$1"; }}'), map: null };
      }
    },
  };
}
