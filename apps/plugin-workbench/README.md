# Plugin workbench

From the Cloud checkout run `bun run plugin:all --port 4400`. The Bun sandbox
serves this SvelteKit workbench alongside the local Connect routes. For panel
edits run `bun run plugin:dev --all --watch`. The normal UI lab and workbench
run together with `bun run dev`.

The SvelteKit route in `src/routes/+page.svelte` owns the request editor,
scenario selector, release information and live results. The navigation
uses the server-provided inventory. Private entries stay out of the bundle.
The route prerenders a data-free shell and mounts a separately compiled
Svelte client from the same route. This lets the workbench keep a self-only
script policy, hot-replace a module without a navigation and retain the draft
in memory. The sandbox serves only `index.html` and `panel.js` from the build.
The static output requires the sandbox API.

```sh
bun run --cwd apps/plugin-workbench check
bun run --cwd apps/plugin-workbench build
bun run plugins:test
bun run plugins:test:watch
```

The BuildKit, cloud and payment fixtures are synthetic. Do not send real
credentials to the local listener. The workbench does not receive authority
to use a production API.
