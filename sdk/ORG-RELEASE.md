# Releasing a plugin repository

Each plugin, the Rust template, the shared SDK and the UI library have
independent versions. [Generated SDK packages](RELEASE.md) follow their
own release process. The CLI embeds the UI scaffold workflow from
`tools/plugin-release/`. The Rust template ships the same workflow and helpers.

## Preview and publish

Use Conventional Commits. In the plugin repository, open Actions and choose
**Semantic plugin release** (`release.yml`). Existing native publishers keep
their workflow file (`plugin.yml`, `native-oci.yml` or `cms.yml`).
Select **Run workflow** on `main`, leave **publish** off, and review the job
summary. A push to a branch or tag cannot publish a release.

The plan runs the semantic-release commit analyzer and release notes generator
against the full checkout. The first stable release uses the source version,
normally `0.1.0`. After a stable `vX.Y.Z` tag, a fix normally proposes a patch,
a feature a minor, and a breaking change a minor before 1.0 or a major thereafter. With no releasable commits
the workflow proposes no release. It never resets an existing plugin to 0.1.0.

1. Update all affected source versions in a reviewed change. For UI plugins,
   keep `package.json`, `plugin.json` and the built manifest in sync. Commit the
   Bun lockfile and vendored UI library. For Rust plugins, update the owning
   Cargo manifest, local entries in `Cargo.lock` and the plugin manifest.
   Run `python3 -I .github/versions.py` from the plugin root.
2. Merge the reviewed change, preview again on `main` and confirm the proposed
   version. A version-only commit should use `chore:` to avoid changing the bump.
3. Dispatch the same workflow on `main` with **publish** enabled. Enter the
   exact approved stable version without the leading `v`. The workflow checks
   the source version and current main SHA before creating the tag. Configure
   the `plugin-release` environment for `main`, with reviewers where required.

For example, from a new plugin with the default workflow, run the preview
first. Run the second command only after reviewing the proposed first release.

```sh
gh workflow run release.yml --ref main
gh workflow run release.yml --ref main -f publish=true -f version=0.1.0
```

The GitHub release includes generated notes and a downloadable `CHANGELOG.md`.
Built UI plugins also attach `plugin.tar.gz`. A Core-distributed plugin can
supply `.github/catalog.json` containing name, description, kind and a
capabilities array, plus `README.md` and `assets/icon.svg`. For
`greenfield-embedded`, omit the capabilities array. The workflow hashes
the root `plugin.yml` to produce `runtimeManifestSha256`. Its release adds
a catalog-only `tabularium.json` bound to the exact source revision.
Verify listing and registry admission separately. A GitHub source release
does not publish packages to a language registry or activate a plugin.

## Verify public listings

After reviewing the public inventory, run `node tools/check-plugin-catalog.mjs`.
This reads every page at [Cloud Plugins](https://plugins.spitzli.cloud/plugins)
and compares the approved repository and version with the reviewed Git tags.
It exits with a nonzero status for missing entries and mismatches. Some plugins
need another catalog kind or operator approval. A matching listing still needs
artifact verification before installation. Private integrations and authoring
tools are excluded.

## Native builds and recovery

Native publishers test the locked Dockerfile before publication. Workflows using
`github-buildx` require a GitHub-hosted Linux x64 runner with an isolated local
BuildKit builder. The check job gets no publishing token. Release jobs are
restricted to manual runs on main and publish by commit SHA. A successful
GitHub release alone is never evidence of a signed registry receipt.

All public native plugins use GitHub-hosted runners, including Neon.
They pin the separate [native Rust SDK](https://github.com/spitzli/cloud-plugin-sdk/releases/tag/v0.2.0)
by full Git revision. Update the validator, release metadata and both
lockfiles alongside the plugin when changing this pin.

For plugins with a registry manifest, run **Signed registry admission**
(`registry.yml`) on main after the GitHub release. Supply the published
stable version without the leading `v`. The workflow resolves its tag,
checks ancestry and verifies the exact manifest, descriptor, source revision,
image repository and signed receipt. Configure `PLUGIN_REGISTRY_URL` and
the trusted `PLUGIN_REGISTRY_PUBLIC_JWK`. Use a scoped `TABULARIUM_TOKEN`
to publish or provide the matching signed receipt through the registry.
GitHub Repository and Mail Relay publish native OCI metadata only.

If publication fails after a tag or image was created, inspect the exact
revision, digests and release assets before recovery. Never move a tag or
overwrite assets. If only registry verification failed, repeat the registry workflow
for the same release once signing or admission is complete.

## Audit and maintain workflow files

Run these commands from the Core checkout with Python 3.11+, PyYAML and an
authenticated GitHub CLI. Audit reads organization metadata, including private
repositories, and compares public entries with `sdk/organization.json`. After
reviewing changes, use `python3 tools/plugin-org.py --update-public` to refresh it.

```sh
python3 tools/plugin-org-release.test.py
bun run plugins:audit
bun run plugins:release-plans
```

The generator reads the local `.sandbox/org-cache` inventory. It validates Git
blob IDs and runs only the local version checker on copied data. It skips
archived repositories and the organization profile. Inspect the resulting
`.sandbox/releases/inventory.json` and each overlay before applying files to
the same repository and revision. Keep both directories private and ignored.
Use an empty output directory when changing inventories or removing old
release tooling. The generator never pushes, dispatches or modifies a checkout.

For an offline rehearsal, install the same pinned analysis plugins once. The
test creates a disposable Git repository and checks initial, patch, minor,
major and catalog releases, stale revisions and incorrect versions.

```sh
npm install --prefix .sandbox/plugin-semantic --ignore-scripts --legacy-peer-deps --no-audit --no-fund --save-exact \
  @semantic-release/commit-analyzer@13.0.1 @semantic-release/release-notes-generator@14.1.0 \
  conventional-changelog-conventionalcommits@9.3.0 semver@7.7.4
node tools/plugin-org-smoke.mjs
```
