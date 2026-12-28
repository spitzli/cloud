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

## Plugin lab

Run `bun run dev` from the Cloud repository root and open
the printed `/lab` page. The example uses the generated Hetzner client
with local VM fixtures. Filter the catalog, stop a running VM, then edit
`src/routes/lab/+page.svelte`. A Vite component update retains the filter
and reads the existing VM state. In the linked workbench, reset the
Hetzner scenario to `empty` to try creating a synthetic VM.

For a custom preview run `bun run plugin:lab stripe` in a second terminal.
The command generates a typed `lab/stripe/Preview.svelte` and a server-side
`lab/stripe/fixture.ts` in this app. The preview opens at `/lab/preview`
on its own port. The scratch directory is ignored by Git. Move code you
want to ship into your plugin repository. The command keeps edits on reopen.

The lab enables requests only in development when `VITE_PLUGIN_ORIGIN`
is an HTTP origin on 127.0.0.1 with an explicit port. Set
`VITE_PLUGIN_WATCH=1` for the sandbox change stream. Without that
stream, use **Refresh** to read changes from the server. Keep both
settings out of production configuration and never add provider secrets.
