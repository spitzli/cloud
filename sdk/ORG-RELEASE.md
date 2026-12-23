# Plugin repository release overlays

Each implementation has its own version and release history. The generated
clients use the separate [SDK release process](RELEASE.md). This generator
prepares local overlays for review. It has no GitHub client, publication
step or permission to activate CI.

## Generate and inspect

Use Python 3.11+ with PyYAML. From the cloud repository run

```sh
python3 tools/plugin-org-release.test.py
bun run plugins:audit
bun run plugins:release-plans
```

For an offline rehearsal against the exact release-please updaters used by
the pinned action, install its dependencies once in the ignored tool directory.

```sh
npm install --prefix .sandbox/release-tool --ignore-scripts --no-audit --no-fund --save-exact release-please@17.3.0
node tools/plugin-org-smoke.mjs
```

This tests a disposable version bump and the local version checker on the
actual source files, including Cargo.lock. It never pushes tags or PRs.
For schema validation add `--schema /path/to/config.json` with a
locally reviewed [release-please schema](https://github.com/googleapis/release-please/blob/main/schemas/config.json)
and the installed Node workspace dependencies. The release overlay uses
[manifest mode](https://github.com/googleapis/release-please/blob/main/docs/manifest-releaser.md).

Use the cache from `tools/plugin-org.py`. Its `repositories.list` supplies
the authoritative list of active repositories, including private ones.
Archived repositories and stale tree files outside the listing are ignored.
For each
repository it contains `<repo>.json` with the Git tree, `<repo>._tags` with
one tag name per line, and `<repo>/<path>` with slashes in the source path
flattened to underscores. Supply the root and workspace Cargo manifests,
release manifests, root and extension package files, extension manifest
sources, standalone descriptors and workflow YAML at the same revision.
The organization profile, template, shared SDK and UI toolkit
are excluded. Compare the inventory with the current organization before
rollout. An incomplete list of repositories cannot be detected from individual
trees.

The local `inventory.json` records source trees, baseline versions, publisher
ownership and standalone lockfile review flags. It and the per-repository
overlays can contain private names and snippets. Keep the whole directory
ignored. Refresh into an empty output directory when changing the inventory.
Only review or copy one repository's files into that same repository, after
checking its tree SHA against the recorded tree. Never copy the inventory.
No existing workflow files are replaced.

## Version ownership

The pinned release-please action opens Conventional Commit release PRs.
The simple strategy maintains `VERSION`, changelog and manifest state.
Targeted extra files update the plugin version in JSON, YAML and TOML.
Cargo workspace members keep their inherited versions. If an external
library inherits from the parent Cloud checkout with no workspace of its
own, its overlay replaces the version line with the plugin manifest version.
The library still uses the parent build environment for its dependencies. Workspace members with explicit
versions follow their own matching version fields. The Cargo.lock selector
uses the generic TOML updater's tagged scalar values to update only local
member packages without a registry or Git source. Auxiliary validators and
dependency constraints retain their own versions. An extension with a literal
TypeScript manifest receives a one-line version annotation in its overlay.
Review that diff carefully, especially when updating the action pin.

For each proposed release, run `python3 -I .github/check-plugin-versions.py`
before merge and the repository's existing locked build and integration
checks on an approved runner. A mismatch blocks the generated workflow.
The checker validates local versions, but cannot repair a stale dependency
graph, build the binary or verify artifact signatures. Resolve any
`lockfileReview` flag by reviewing and regenerating dependencies in that
repository before enabling releases. Confirm the initial version and existing
tags. An untagged project starts with a 0.0.0 release manifest and uses its declared version as initial-version.
Keep prerelease projects on their prerelease line until a deliberate switch.

## Activation is separate

- The generated workflow starts only on pushes to a protected default
  branch in the matching repository after an owner enables
  `SPITZLI_PLUGIN_AUTORELEASE`. It needs permission to open release PRs.
  An owner must first approve the runner, location, budget and permissions.
  Generated `ubuntu-24.04` is a runner label and gives no EU placement guarantee.
- Repositories without a pre-existing tag publisher use release-please for
  GitHub release creation. A source release alone does not publish images,
  SDKs or registry admissions.
- Where a tag publisher exists, release-please skips GitHub releases. An
  approved version change on the default branch hands the exact source SHA
  to that publisher via a new `v<version>` tag. The initial overlay addition
  skips tag creation. A conflicting existing tag stops the handoff. This
  path requires an explicitly provided, narrowly scoped repository App token
  in `SPITZLI_PLUGIN_TAG_TOKEN` to trigger the downstream tag workflow.
  Never embed credentials in the overlay. Keep the existing Blacksmith
  readiness and builder readiness flags disabled. The handoff remains
  blocked while either flag is off or no region is configured.
- Keep merges reviewed. A missed or interrupted tag event requires checking
  the merged PR, tag SHA and existing release before retrying the original
  workflow. Avoid creating a second release or moving an existing tag.
  Disable the opt-in variable to stop further automation.
