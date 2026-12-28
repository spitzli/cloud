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

## Plugin pages

Use `connectPlugin` for `project_tools`. For an `operator_pages` or
`account_pages` contribution, import `connectPanelPlugin` from the same
entry point. Supply an English `title` and optionally a German translation
in the release manifest.

```json
{
  "id": "overview",
  "type": "page",
  "slot": "account_pages",
  "title": "Usage",
  "translations": { "de": "Nutzung" },
  "artifact": { "entry": "dist/index.html", "sha256": "<artifact SHA-256>" }
}
```

Set `uiPlugins.origin` to a separate artifact origin. Each deployment pins
a manifest and explicitly approves its panel slots in `uiPlugins.releases`.
For example, an account release has the following approval.

```json
{
  "manifest": "usage/plugin.json",
  "sha256": "<manifest SHA-256>",
  "slots": ["account_pages"]
}
```

A mixed release requires all declared panel slots. The `projects` allowlist
is mandatory whenever the release also includes `project_tools`. Project
IDs stay decimal strings. Approval of one slot grants no other slot.

```ts
import { connectPanelPlugin, heading, mount } from '@spitzli/ui/plugin';

const params = new URLSearchParams(location.search);
const disconnect = connectPanelPlugin(
  params.get('parent') ?? '',
  params.get('channel') ?? '',
  ({ scope, locale, plugin, contribution }) => {
    if (scope !== 'account' || plugin !== 'example.usage' || contribution !== 'overview') return;
    mount(heading(1, locale === 'de' ? 'Nutzung' : 'Usage'));
  },
);
window.addEventListener('pagehide', disconnect, { once: true });
```

The host checks the session and release again before replying through the
message channel. The callback receives display context only. It receives
no bearer token, session cookie, personal data or tenant credentials.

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

## Workspace components

Use `ProjectList` with projects ordered by most recent build. Provide a
unique `href` per project. The list filters by name or address and can
sort alphabetically. Set `searchable={false}` for a dashboard summary.
Use `bind:query` to synchronize search, `onselect` for client-side
navigation, and `oncreate` and `onguide` for the empty state.

```svelte
<script lang="ts">
  import '@spitzli/ui/design.css';
  import { ProjectList, UsageMeter, type ProjectSummary } from '@spitzli/ui';

  const projects: ProjectSummary[] = [
    { name: 'Shop', href: '/projects/shop', apps: 2, databases: 1, status: 'building' }
  ];
</script>

<UsageMeter label="Memory" value={1.5} limit={4} unit="GiB" />
<ProjectList {projects} />
```

`ProjectRow`, `AlertRow` and `SidebarItem` render links. The decorative
`Icon` accepts names from `consoleIcons`. Give the containing control
an accessible label. The Workspace stories demonstrate local interaction
with synthetic data and native popovers and dialogs.

### FormDialog

Use `FormDialog` from `@spitzli/ui` with `@spitzli/ui/design.css`. Supply a
`title` and a form with an explicit submit button as children. The default
drawer is for creating and editing. Use `mode="confirm"` for short destructive
confirmations. Localize `closeLabel` and `cancelLabel` when needed. The
server-rendered disclosure remains usable before hydration. Native dialog
handles focus containment and Escape. The same enhancement is available
from `@spitzli/ui/dialog` for HTML disclosures.
