# Plugin SDK release runbook

## What moves together

The plugin SDK line has one version in `sdk/version.json`. All generated
npm clients, Rust crates, `@spitzli/plugin` and `@spitzli/sandbox` use this
version. Publishing the sandbox last lets its exact-version dependencies
resolve. Plugin binaries, the public Cloud SDK, CLI and the UI library retain
their existing release lines.

The generator uses checked-in contracts, never an unpinned network schema.
For a provider upgrade, review its contract changes, run Buf breaking checks
against the previous revision, regenerate and run the [checks](README.md).
The Stripe generator validates the source digest after removing the added
RPC documentation. The Billing v1 source came from cloud-plugin/billing
at 1ed1db705cc2bff4a7b4e5bc5a63e69812844285. Update requests.json from
that plugin's schema export when its actions change. Check legacy adapters
separately before claiming parity. Generated files do not activate a provider.

## Release automation

The workflow `.github/workflows/plugin-sdks.yml` is dormant until configured
on protected main. It uses the official semantic-release commit analyzer with
the Conventional Commits preset, scoped to SDK generators, packages and
contracts. A fix increments the patch version, a feature increments the minor
version and a breaking change increments the major version, including 0.x.
Merge or squash with the intended conventional title.

- `bun run plugins:release plan` prints the next version, or an empty line if
  no release is due. It needs full Git history.
- `bun run plugins:release prepare` updates a clean checkout, regenerates
  packages and type bindings, and refreshes the lockfiles. Inspect the diff.
- Enable `SPITZLI_PLUGIN_SDK_CI=true` to verify main changes. The workflow
  includes a pinned native provider checkout and a local simulator test.
- Enable `SPITZLI_PLUGIN_SDK_UPDATES=true` for update PRs. Configure
  `PLUGIN_RELEASE_PR_TOKEN` as a narrowly scoped automation identity that
  can write the release branch and open PRs with independent checks. Keep
  main protected, require up-to-date branches and review stale release PRs.
  A second push never force-updates an existing release PR. Close or refresh
  any superseded version proposal before merging.
- Enable `SPITZLI_PLUGIN_SDK_PUBLISH=true` only after registry onboarding.
  Merging the version change then selects the release. The registry jobs run
  under the separate protected environments `npm-release` and `crates-release`.
  Only the selected release commit should be approved. A manual dispatch must
  specify the exact version on the current release commit.

## Before enabling publication

Confirm ownership and availability of every registry name and obtain approval
for all distributable schemas. Review the [npm trusted publisher setup](https://docs.npmjs.com/trusted-publishers/)
and [crates.io trusted publishing setup](https://crates.io/docs/trusted-publishing)
for spitzli/cloud, workflow plugin-sdks.yml and the matching environment.
Bootstrap new names through the registry's supported first-release process.
Pace new crate registration separately from updates. The workflow is for
configured trusted publishers. There is no fallback to personal credentials.
Do not enable it until the repository's runner location and cost policy permit
the selected GitHub-hosted runners. The existing Buf workflow is independent.

Re-run failed jobs from the **original GitHub run** for a partial release.
Existing versions are accepted only when the registry digest matches the local
archive. Cargo embeds source revision information. Never resume from an
unrelated commit, replace an existing version or ignore an integrity conflict.
When a registry throttles a job, wait for the registry window and rerun that
job. Verify both registries before advertising the new version. Neither dry
runs nor passing local tests prove trusted publishing is configured.
