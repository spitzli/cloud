# Contributing to Spitzli Cloud

Greenfield development happens on [`feat/refactor`](https://github.com/spitzli/cloud/tree/feat/refactor).
Use that branch as the base for Greenfield changes.

```sh
git clone --branch feat/refactor https://github.com/spitzli/cloud.git
cd cloud
just plugin-sources
bun install --frozen-lockfile
bunx --no-install playwright install --only-shell chromium
just check
```

The pinned Rust toolchain is in `rust-toolchain.toml`. See the
[development guide](https://docs.spitzli.cloud/developers/local-development)
for Docker, PostgreSQL and the acceptance fixtures.

Open an [issue](https://github.com/spitzli/cloud/issues) to report a bug or
propose a change. Submit a pull request against `feat/refactor` and include
the linked issue when there is one, the reason for the change and the checks
you ran.

Add automated tests for major new functionality. For a bug fix, include a
regression test when it can reliably reproduce the failure. Run `just check`
before proposing a change. It runs the workspace tests, rustfmt, Clippy and
ESLint, along with the contract and TypeScript checks.

For public API changes, edit the Protobuf and binding sources and run
`just contracts-generate`. For plugin changes, include the manifest or service
version and a local install or compatibility test. Public documentation lives
in [spitzli/docs](https://github.com/spitzli/docs).

Contributions use the component license in [LICENSING.md](LICENSING.md).
Identify any imported code and preserve its license and attribution.
Report vulnerabilities through the private channel in [SECURITY.md](SECURITY.md).
