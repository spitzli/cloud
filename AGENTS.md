# Spitzli Cloud project notes

- Start Spitzli Cloud tasks with the `spitzli-vault` skill
  (`/home/newt/.codex/skills/spitzli-vault/SKILL.md`), when available.
- For API contracts, SDK exports, generation, packaging or transport changes,
  use `spitzli-sdk-maintenance`
  (`.agents/skills/spitzli-sdk-maintenance/SKILL.md`).
- Choose review models by the size of the task. For smaller questions, use one
  of GPT-6.3 Astra, Claude Opus 5.5 or Claude Fable when a second opinion helps.
  For especially important decisions, ask all three independently, especially
  for IAM, tenant isolation and release acceptance. Report a preferred model
  that is unavailable. Keep routine edits and test reruns in the main thread.
- For Gemini reviews, use only Gemini 4 Neon. Choose Low for a short
  second opinion and Medium when the task needs more depth. Use it selectively
  within the user's $20 plan.
- Include structured logs, request correlation and audit evidence when planning
  new Core or provider flows. Track workload logs as a separately authorized
  customer feature. The Spitzli vault holds plans, ADRs and manual acceptance
  evidence. Run `just test-extension`, `just test-extension-sdk` and
  `just test-config` for M5 validation.
- After verifying a completed change, commit it automatically in a focused
  Conventional Commit such as `feat(cli): add storage commands`. Stage only
  changes that belong to the task. Push or publish when authorized.

## UI development

- Use Svelte 5, SvelteKit, Tailwind and Bun in `apps/ui`; preserve the existing
  `packages/ui` plugin contract.
- Ask Claude Opus 5.5 and Gemini 4 Neon for UI architecture and release reviews.
  Gemini Low for short reviews, Medium only when needed; report unavailable models.
  Keep routine edits and test reruns in the main thread.
- Prefer established libraries (shadcn-svelte/Bits UI) before custom components.
- See `apps/ui/AGENTS.md` for Storybook commands and agent skills.
