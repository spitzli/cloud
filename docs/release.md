# Core release runbook

The manual [Core release workflow](../.github/workflows/core-release.yml)
builds one version of the CLI, the UI library and all SDKs. With registry
publication enabled, it also publishes the Protobuf contracts.
Pushes and tags never start a release.

| Output | Contents |
| --- | --- |
| crates.io | `spitzli-cli`, `spitzli-cloud-sdk` and every provider crate in `sdk/rust` |
| npm | `@spitzli/cli`, `@spitzli/cloud`, `@spitzli/ui`, `@spitzli/plugin`, `@spitzli/sandbox` and every provider package |
| Buf | All modules in `buf.registry.yaml` with `main` and `vX.Y.Z` labels |
| GitHub | Tag, changelog, Linux, macOS and Windows CLI archives for x86-64 and ARM64, `install.sh`, `install.ps1`, npm launcher tarball, SDK package archive, checksums |

Starting with 0.2.1 the six CLI builds run on native GitHub runners.
Every runner tests the CLI and executes the unpacked binary. Windows also
checks installation, replacement and rejection of an invalid checksum.
The release job requires the exact six filenames at the planned version.
The archives use SHA-256 integrity checks. Platform code signing and Apple
notarization are separate from these checks.

Server images and the repositories in the plugin organization
are not part of this workflow.

## Versions and changelog

semantic-release reads the Conventional Commits on main since the last `vX.Y.Z`
tag. The first version is `0.2.0` (the legacy npm CLI already occupies `0.1.0`) and covers the history since the new
Core started in `e78a2f57`. The old `v0.1.0-alpha.*` tags are ignored.
Afterwards a fix raises the patch, a feature the minor and a breaking change
the minor version before 1.0 or the major version from 1.0 onwards.

Tags hold the version. The workflow stamps manifests and lockfiles in its own
checkout and never pushes to main, so checked-in versions can be older.
The changelog is the text of the GitHub Release. The API version in
`contracts/bindings.json` is independent.

## Set up once

The full registry release requires the first three settings below. For a GitHub-only release, select `github_only` on a verified main revision. This publishes both CLI installers, binaries and SDK archives without registry credentials.

1. Protect main with a branch rule or ruleset.
2. Create the environment `core-release`. Add required reviewers and allow
   deployments from the branch `main` only.
3. Set the repository variable `SPITZLI_CORE_RELEASE` to `true`.
4. Store these as secrets **of the environment**, not of the repository:

   | Secret | Purpose |
   | --- | --- |
   | `BUF_TOKEN` | Write access to the Spitzli Buf modules |
   | `NPM_BOOTSTRAP_TOKEN` | Short-lived granular token for the `@spitzli` scope with publish access and 2FA bypass |
   | `CRATES_BOOTSTRAP_TOKEN` | Short-lived token with the scope `publish-new` |

5. After the first release, register a trusted publisher for every
   [npm package](https://docs.npmjs.com/trusted-publishers/) and
   [crate](https://crates.io/docs/trusted-publishing): repository
   `spitzli/cloud`, workflow `core-release.yml`, environment `core-release`.
   Allow direct publishing on npm. Then delete both bootstrap tokens.

Registries only accept trusted publishing for names that already exist. The
workflow uses a bootstrap token for new names and trusted publishing for all
others. A new provider needs a bootstrap token again for its first release.

## Publish to the registries

1. Wait for the Greenfield checks of the latest main commit to pass.
2. Run the workflow on main without `publish`. This rehearses the version,
   changelog, tests and packages. It needs no secrets or approval.
3. Run it again with `publish` enabled and `github_only` disabled. Review the plan in the run summary, then
   approve the `reserve` job. It checks the credentials and creates the tag.
4. Approve the `buf`, `npm` and `crates` jobs. The GitHub Release appears
   once every registry holds exactly the verified archives.

New crates may be rate limited. The workflow respects registry retry times.
Resume a timed-out run with the same tag.

## Finish an interrupted release

- Use **Re-run failed jobs** in the same run. Published packages are skipped
  if their digest matches. Any difference stops the job.
- If the run or its artifacts are gone, start a new run with `publish` and
  `resume_version` and disable `github_only` for registry publication. It rebuilds from the tag, even if main has moved on.
  Fixes to `tools/core-release` on main apply to this run.
- Only the newest version can be resumed. A new version stays blocked until
  the previous one has a GitHub Release.
- If a version cannot be finished, publish a GitHub Release for its tag that
  names the missing packages. This unblocks the next version. Never move or
  reuse a tag.

## Check the tooling locally

Use the Node.js version pinned in the workflow.

```sh
(cd tools/core-release && bun install --frozen-lockfile --ignore-scripts)
bun test ./tools/core-release/core-release.test.mjs
node tools/core-release/core-release.mjs plan ./target/release-plan
```

`plan` prints the next version and writes the changelog without changing the
repository. Commands that publish refuse to run outside the workflow.
