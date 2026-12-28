# Release checklist

Build a SvelteKit project tool with Svelte 5, Bun and the shared Spitzli UI
library. Each tab keeps its own checklist. No server state or credentials
are required.

## Try it locally

Use Bun 1.4.3. In the Cloud workspace, install dependencies at the root and
then change to `examples/ui-only-plugin`. In a standalone checkout, use the
`@spitzli/ui` package supplied with the starter or a compatible local tarball.

```sh
bun install --ignore-scripts
bun run dev --host 127.0.0.1 --port 5173
```

Open the printed loopback address. Check the first item, then change its
label in `src/routes/+page.svelte`. The top-level development preview shows
synthetic project 42 and keeps the checks in memory across component updates.
Only the Console can provide a real approved project context. The production
artifact excludes the synthetic preview.

## Customize and build

Set the package name in `package.json`. In `plugin.json`, set the plugin
`id`, release `version`, contribution ID and `title`. Use lowercase identifiers
with digits, dots or hyphens and a three-part numeric version. The page title
and its navigation entry use the same metadata.

```sh
bun run check
bun test
bun run build
```

The build produces `dist/manifest.json` and `dist/index.html`. Run
`bun build.ts /path/to/output` for a different destination, or use
`bun examples/ui-only-plugin/build.ts target/my-checklist` from the Cloud
workspace. The final manifest pins the HTML bytes by SHA-256. Review and
approve the release for selected projects in the Console. Rebuild and review
the digest after every change.

## Host contract

Use the shared `spitzli-*` classes and `@spitzli/ui` components. Keep
application CSS, external assets, server routes and network calls outside
this isolated single-page release. SvelteKit uses an inline client bundle
and hash routing. Bun wraps the bootstrap script in the host's fixed page
format. The Console enforces a 512 KiB limit, a separate origin, script
and style digests, and a sandbox that forbids network access.

The `@spitzli/ui/plugin` bridge receives the project ID over a per-load
channel. Keep IDs as decimal strings. The parent host remains responsible
for checking the project grant. Use a separate approved backend contract
for operations that require authorization.

When changing the pinned Kit version, review the build-only adaptation in
`isolated-page.ts`. The embedded client must avoid online version checks and
inline style attributes on its route announcer. Verify the complete
handshake with `just test-config` in the Cloud checkout.
