# Spitzli Design

Svelte 5 + SvelteKit 3 + Tailwind 4. Bun 1.4.3 is the package manager and
runtime for local scripts, builds and story tests. This is tooling groundwork,
not the finished console. Do not change the existing `packages/ui` plugin API.

## Public language

Use English for UI copy, documentation shown in the product, social metadata,
image text and alternative text. Use `en_US` for Open Graph. The language of a
conversation does not change the product language; only localize when requested.

## Shared working agreement

Read the [shared contribution guide](README.md#shared-contribution-guide-humans-and-agents)
before UI work. It defines component placement, reuse, states, accessibility,
checks and handoffs for humans and agents. Do not maintain a conflicting second
definition of done. Report only checks and reviews that actually ran.

## Reuse and tests

- Start with the installed Storybook `component-docs` and `write-stories` skills
  in the repository `.agents/skills` (also available to Claude).
- Run their commands from `apps/ui`, replacing `npx` with
  `bunx --bun --no-install`. Use `storybook skills <name>` for current guidance.
- Prefer shadcn-svelte registry components / Bits UI over custom primitives.
  The installed button is the seed; add further components only when needed.
- Stories are `.stories.svelte` files. Use `preview.meta`, `storybook/test`,
  accessible role queries and meaningful assertions. No real services or secrets.
- Styles come from `src/routes/layout.css` in both the app and Storybook.
- `bun run ui:check`, `ui:lint`, `ui:test`, `ui:build` and `ui:storybook:build`
  run from the repository root. Accessibility failures must stay fatal.
- Vitest discovers stories; do not add `*.test.ts` here without isolating it
  from the root Bun test runner. Use the existing browser story test project.
- Ask Claude Opus 5.5 and Gemini 4 Neon for architecture/release reviews.
  Gemini Low for concise review; Medium only when justified. Report failures.

## Agent discovery

`bun run ui:storybook` binds to 127.0.0.1:6006. The local MCP URL is
`http://127.0.0.1:6006/mcp`. CLI discovery also works without a running server:
`bunx --bun --no-install storybook tools docs list`.

Hosted `index.json` and `manifests/components.json` expose public story/component
metadata. The public deployment is static; local test/write capabilities are
never hosted. Use the `/ui-review` skill to inspect changed components.
