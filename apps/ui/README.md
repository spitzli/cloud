# Spitzli Design

Svelte 5, SvelteKit 3, Tailwind 4 and Storybook 11, with Bun 1.4.3. Hosted at
<https://ui.spitzli.cloud>. This prepares UI development; the foundation stories
are technical fixtures, not a finished product UI. The workbench uses existing Spitzli branding.

## Development

From the repository root:

```sh
bun install --frozen-lockfile
bun run ui:storybook             # http://127.0.0.1:6006
bun run ui:dev                   # minimal SvelteKit host
bun run ui:check
bun run ui:lint
bun run ui:test                  # real Chromium interactions + axe
bun run ui:build
bun run ui:storybook:build       # apps/ui/storybook-static
bun run --cwd apps/ui smoke https://ui.spitzli.cloud
```

Install Chromium once with `cd apps/ui && bunx --no-install playwright install chromium`.
CI uses `--with-deps` on Ubuntu. All main commands use Bun as the runtime.
Node 22.22.3 remains available in CI for upstream tooling compatibility.
SvelteKit has its own TypeScript 6; the existing Core SDK keeps TypeScript 5.9.
Do not add another package lock. The root Bun workspace lock is authoritative.

## Established building blocks

- [shadcn-svelte](https://www.shadcn-svelte.com/docs): initialized with the
  Nova component structure and one upstream button. `components.json` and the shared
  Tailwind stylesheet are ready. Add only needed primitives with
  `bunx --no-install shadcn-svelte add <component>` from this directory.
  That upstream CLI officially supports Node, so it is intentionally not forced
  onto Bun. Bun still installs and locks dependencies.
- [Bits UI](https://www.bits-ui.com/): shadcn's base for complex interactive
  primitives. Do not invent dialog focus management, menus or combobox behavior.
- [Lucide](https://lucide.dev/): installed Svelte icons. Stack Sans Text/Headline and the Spitzli icon are
  reused from the existing login branding and self-hosted (font license included).
- Official Storybook Docs, Accessibility, Vitest/Playwright and MCP addons.
  React/ReactDOM are Storybook documentation dependencies, not the app framework.
- When the first networked stories arrive, use MSW rather than handwritten fetch
  replacements. Pick forms/tables libraries for an actual feature, not in advance.

The upstream destructive token was darkened after axe found insufficient contrast.
CI also starts the read-only container and checks interactions, MDX and autodocs
in Chromium, catching failures that a successful bundle alone does not detect.

Eleven foundation stories cover interaction, keyboard activation, disabled state,
light/dark and the upstream button variants. They do not prove future product
accessibility; each new component needs its own states and checks.

## Appearance

The canvas starts dark. Use the toolbar's theme menu to switch between `dark`
and `light`; it changes the document-level theme and the full canvas background.
Stories named Dark/Light pin their theme for reproducible checks. The manager and
documentation use the dark Spitzli Design theme; components use the shared
light/dark Tailwind tokens. Stack Sans, the icon and the palette come from the
existing Spitzli login brand. Use `/ui-review` for a rendered component review.

## Shared contribution guide: humans and agents

Humans and agents use the same workflow and acceptance criteria.
[AGENTS.md](AGENTS.md) adds agent-specific commands.

1. Inspect existing stories and component APIs. Reuse local components first,
   then check shadcn-svelte/Bits UI. Explain new dependencies or custom primitives.
2. Define relevant states in stories: variants, disabled/loading, empty/error
   and success. Keep fixtures deterministic and synthetic. Use MSW when the
   first networked stories are introduced.
3. Use Svelte 5 runes and typed props. Reusable components belong in
   `src/lib/components`, upstream primitives in `src/lib/components/ui`, routes
   in `src/routes`. Colocate future component stories with their components;
   `src/stories/Foundation` is only the integration fixture.
4. Use shared semantic Tailwind tokens from `src/routes/layout.css`. Check light
   and dark appearance, narrow viewports, keyboard navigation, focus and accessible
   names. Reuse library focus/ARIA behavior. Axe complements manual checks.
5. For component/runtime changes, run the five root commands `ui:check`,
   `ui:lint`, `ui:test`, `ui:build` and `ui:storybook:build`. Documentation-only
   changes need formatting/link checks; CI still gates publication. Serving and
   deployment changes also need the container smoke test.
6. In the PR or handoff, include what changed, affected story IDs/links, checks
   actually run and remaining limitations. Architecture/release decisions get
   Claude Opus 5.5 and Gemini 4 Neon reviews; routine edits do not need another
   model review. Record unavailable reviewers honestly.

A component change is ready when its relevant states are documented, interactions
have meaningful assertions, accessibility checks pass, and human review covers
keyboard use and responsive behavior. Never silence a failing check to ship.
Keep component code, stories, tokens and usage guidance in the same change.

Use feature branches/PRs for collaborative changes. `feat/refactor` is currently
the published integration branch: pushes start CI and can update the public
workbench. Do not mix unrelated Core changes into UI commits or alter the existing
`packages/ui` plugin API as part of routine UI work.

Editor recommendations live in this directory's `.vscode` (open `apps/ui` as an
editor folder): Svelte, ESLint, Prettier and Tailwind CSS.

## Agent DX

See [AGENTS.md](AGENTS.md). Official versioned skills are installed in
`.agents/skills` and `.claude/skills`, recorded in root `skills-lock.json`.
Available skills (invoke by name in a compatible agent, or open their `SKILL.md`):

| Skill                | Purpose                                                   |
| -------------------- | --------------------------------------------------------- |
| `/component-docs`    | Find existing components, props and usage before editing. |
| `/write-stories`     | Author stories using this project's current conventions.  |
| `/test-stories`      | Run story interactions and accessibility checks.          |
| `/ui-review`         | Create a rendered review of components and their states.  |
| `/storybook-setup`   | Maintain the installed Storybook setup.                   |
| `/storybook-upgrade` | Upgrade Storybook and its conventions deliberately.       |

From this directory:

```sh
bunx --bun --no-install storybook tools docs list
bunx --bun --no-install storybook tools docs show --id stories-foundation
bunx --bun --no-install storybook tools test run
```

With local Storybook running, add `http://127.0.0.1:6006/mcp` as an HTTP MCP server
in your agent client. No global user configuration is changed by this repository.
Published discovery: `/index.json` and `/manifests/components.json`. No live dev
server/MCP is exposed in production. All stories, docs and fixtures are public.

## Link previews

Public copy and social metadata are in English (`en_US`), independently of the
language used in development conversations.

Storybook's manager and direct story iframe, plus the SvelteKit host, include
static Open Graph and Twitter Card tags. Links share the Spitzli Design title,
description and a branded 1200×630 PNG. The canonical URL is the workbench root;
individual stories currently share the same card.

The image source is `tools/og-image.html`. Regenerate after changing its copy or
branding with `bun run --cwd apps/ui og:render` (Chromium required). Commit the
result at `static/spitzli/design-og-en.png`. Keep the metadata in both Storybook
head files and `src/app.html` consistent. CI verifies metadata without JavaScript
and checks the image response and PNG dimensions.

## Hosting and Git integration

`.github/workflows/ui.yml` checks pull requests and pushes to `feat/refactor`.
Only successful checks on that branch publish
`ghcr.io/spitzli/cloud-ui:sha-<commit>` using the workflow's scoped package token.
Core's dedicated updater validates the successful workflow for the branch head,
resolves the image digest and updates only the UI deployment. No CI root SSH
credentials. Initial GHCR package visibility must be public for anonymous pulls.

The runtime image contains only the static Storybook build, serves port 8080,
runs as UID 65532, and needs writable `/tmp` with an otherwise read-only root.
`nginx.conf` emits JSON request logs with a response `X-Request-ID`.
Build manually after the checks:

```sh
docker build -t spitzli-ui:manual apps/ui
```

Management cluster, HAProxy/TLS, DNS, updater and rollback are owned by the
sibling Infra repository (`platform/ui`, `fleet/management/ui`). Website and Core
customer workloads are separate. A failed workflow never advances the deployment.
