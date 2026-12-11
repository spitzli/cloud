# Spitzli UI

The shared UI package provides the plugin context bridge, browser primitives,
styles and Svelte components. Import Svelte components from `@spitzli/ui/svelte`
with Svelte 5 and a Svelte-aware bundler. Call the `@spitzli/ui/build` helper
under Bun when packaging a plugin. The browser entry has no Bun runtime
dependency.

See the [Svelte plugin example](https://github.com/spitzli/cloud/tree/main/examples/ui-only-plugin).

Plugin artifacts pin the host's UI library version and shared stylesheet.
Rebuild and approve the plugin when its installation upgrades either one.
