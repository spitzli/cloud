# Spitzli Cloud Console

SvelteKit 3 and Svelte 5 development scaffold. From the repository root:

```sh
bun install --frozen-lockfile
bun run console:ui:dev
bun run console:ui:check
bun run console:ui:build
```

The static build is a development shell with an empty workspace view.
The existing Bun console in the parent directory owns account sessions and
plugin authorization. When connecting this shell to it, reuse the existing
server-side session boundary and keep plugin pages on their dedicated origin.
Use `@spitzli/ui` for shared primitives and `apps/ui` for Storybook.
