# Greenfield release checklist

Record the version, commit SHA, release profile and expected artifacts.
Run the checks from a fresh checkout of that revision using the toolchain
and setup in [CONTRIBUTING.md](../CONTRIBUTING.md).

1. Link the candidate's [Greenfield checks](../.github/workflows/greenfield-check.yml).
   `just check` includes Clippy and ESLint as static analysis, with warnings
   treated as errors for the code they check. Run the [manual integration job](../.github/workflows/quality.yml)
   on the protected candidate ref with the authorized runner.
2. Record `cargo audit`, `bun audit` and `(cd apps/auth && bun audit)` when
   releasing the auth profile. Install `cargo-audit` from its official
   sources if needed. Review findings for each shipped profile and track any
   applicable fixes. Record the date and disposition of open findings.
3. Build the [distribution](development.md#build-a-distribution) for the exact
   commit. On a clean supported system, verify the SHA-256 manifest and check
   installation, `spitzli --version` and the advertised API and CLI paths.
   Verify the bundled license texts, notices and matching source archive.
   For a hosted Core, verify that its `/source` link resolves over HTTPS
   to the archive for the deployed revision.
4. Publish versioned, human-readable release notes. State who should install
   or upgrade, what changed, supported profiles, known limitations and any
   migration or rollback steps. Identify already public CVEs or advisory IDs
   for project runtime vulnerabilities fixed in the release. Publish the
   artifacts and checksums over HTTPS.

For the [OpenSSF Passing self-assessment](https://www.bestpractices.dev/en/criteria/0),
link the public release notes, source, build and test results, contribution
guide and vulnerability reporting policy. Confirm actual response times
from the issue tracker and private advisory history before attesting to
them. Keep private report contents out of the evidence.

## Plugin release checks

A plugin binary, its generated clients and an approved installation can
have different versions. Track the exact source revision and artifact
digest for each. Check the [SDK release runbook](../sdk/RELEASE.md) for
package versions and registry onboarding. Use the [repository automation
guide](../sdk/ORG-RELEASE.md) for per-plugin release proposals.

- Verify generated files, pack the npm clients and build every Rust crate from
  a clean checkout. Rehearse the plugin version changes against the matching
  manifests and lockfiles. Review any inheritance changes in the overlay.
- Record which tests used the local mock, the native simulator or a live
  service. Exercise the access boundary, upgrade and rollback with the target
  host before reporting production readiness.
- Rebuild the public plugin service index and check all guide URLs against
  the reviewed candidate. Publish documentation that requires a new SDK only
  once its source or verified package is available to readers.
- After an authorized release, check version, digest, availability and
  installation separately. A published schema or tag alone grants no access.
