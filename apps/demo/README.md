# Local Cloud demo

From the Cloud checkout, run `bun install --frozen-lockfile` and
`just demo-ui`. The command builds the SvelteKit application with Bun,
starts Core with disposable test services and prints the loopback address.
Stop the demo with Ctrl+C.

Change `src/routes/+page.svelte` and `src/routes/model.ts` for the
workspace UI. The stylesheet lives in `static/demo.css`. The standalone
Vite preview only renders the shell. Use `just demo-ui` for synthetic
workspace data, local DNS, mail and rollout actions.

The demo server owns the two local API routes and serves three static
assets from `dist/`. The Kit build emits an inline application, then
`build.ts` moves its bootstrap into the same-origin `/demo.js` file.
The existing content security policy disallows inline scripts and styles.
Keep the [shared Kit compatibility helper](../../examples/ui-only-plugin/isolated-page.ts)
in sync with the pinned SvelteKit version.

```sh
bun run --cwd apps/demo check
bun run --cwd apps/demo build
just test-demo-ui
```

The Chromium test exercises both workspaces, isolation, builds, domains,
identity, file areas, updates, mail, metrics and a narrow viewport.
