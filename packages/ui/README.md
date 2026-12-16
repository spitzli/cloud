# Spitzli UI

The shared UI package provides the plugin context bridge, browser primitives,
styles and Svelte components. Import Svelte components from `@spitzli/ui`
with Svelte 5 and a Svelte-aware bundler. Import `connectPlugin` and the
framework-independent DOM helpers from `@spitzli/ui/plugin`. Call the `@spitzli/ui/build` helper
under Bun when packaging a plugin. The browser entry has no Bun runtime
dependency.

See the [Svelte plugin example](https://github.com/spitzli/cloud/tree/main/examples/ui-only-plugin).

Plugin artifacts pin the host's UI library version and shared stylesheet.
Rebuild and approve the plugin when its installation upgrades either one.

## Design system

Import `@spitzli/ui/design.css` once in the application layout. Import
`Button`, `Field`, `Tab`, `Avatar` and `StatusBadge` from `@spitzli/ui`.
The stylesheet includes Stack Sans, Geist Mono and the Figma color tokens.
Use the root class `dark` or scope a palette with `data-spitzli-theme="dark"`
or `data-spitzli-theme="light"`. Light Live and Building labels use separate
contrast-adjusted text tokens. The original status colors remain available.

```svelte
<script lang="ts">
  import '@spitzli/ui/design.css';
  import { Field, Button } from '@spitzli/ui';
  let project = $state('');
</script>

<Field label="Project name" bind:value={project} />
<Button disabled={!project.trim()}>Deploy</Button>
```

Pass `options` to Field for a native select. Tab is a navigation link with
`active` indicating the current page. For self-contained plugin documents,
use `PluginButton` and the embedded plugin stylesheet.
