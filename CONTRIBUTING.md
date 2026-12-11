# Contributing to Spitzli Cloud

Greenfield development happens on [`feat/refactor`](https://github.com/spitzli/cloud/tree/feat/refactor).
Use that branch as the base for Greenfield changes.

```sh
git clone --branch feat/refactor --recurse-submodules https://github.com/spitzli/cloud.git
cd cloud
bun install --frozen-lockfile
bunx --no-install playwright install --only-shell chromium
just check
```

The pinned Rust toolchain is in `rust-toolchain.toml`. See the
[development guide](https://docs.spitzli.cloud/developers/local-development)
for Docker, PostgreSQL and the acceptance fixtures.

Keep the change focused and include the checks you ran in the PR. For public
API changes, edit the Protobuf and binding sources and run
`just contracts-generate`. For plugin changes, include the manifest or service
version and a local install or compatibility test. Public documentation lives
in [spitzli/docs](https://github.com/spitzli/docs).

Contributions use the component license in [LICENSING.md](LICENSING.md).
Identify any imported code and preserve its license and attribution.
Report vulnerabilities through the private channel in [SECURITY.md](SECURITY.md).
