# Backup planner

This Svelte 5 project tool estimates the total space for daily full backups
and an optional second copy. It runs in a sandboxed frame with the shared
`@spitzli/ui` stylesheet, button and project bridge. Values stay in the tab.
It never reads project storage, creates backups or changes retention.

## Try it with the CLI

From the Cloud checkout with Bun 1.4.3 and a built development CLI, create
a standalone project. The example replaces only the metadata and the
calculator source. The build, release workflow and UI package come from
the current scaffold.

```sh
example="$PWD/examples/backup-planner"
cli="$PWD/target/debug/spitzli"
cd "$(mktemp -d)"
"$cli" plugin create backup-planner
cd backup-planner
cp "$example/plugin.json" .
cp -R "$example/src/." src/
"$cli" plugin test
"$cli" plugin build
"$cli" plugin validate
"$cli" plugin dev
```

Open the printed preview URL. The defaults use 480 GiB of a 512 GiB budget.
Enable the second copy to see a 448 GiB shortfall. Stop the preview with
Ctrl+C. For Console installation, review the digest of `dist/manifest.json`
and approve the release for the intended projects.

## Check the production page

With Node 24, Python 3.11+, workspace dependencies and Playwright Chromium
installed, run `bun --no-env-file examples/backup-planner/check.ts` from
the repository root. This checks the manual release workflow and uses
the scaffold generator directly, builds a temporary project and loads the
artifact with the Console's actual registry and content security policy.
A simulated parent frame supplies a synthetic project ID. The test intercepts
browser requests locally and requires no account.
