# Native Hetzner development sandbox

Use this opt-in path to exercise the provider's actual Rust VM logic. For
frontend work without a Rust toolchain, use the in-memory Connect handlers in
`@spitzli/sandbox`.

## Run locally

From the cloud repository, with Node 24, the installed workspace dependencies,
Git, Python 3.12+, Rust 1.98.1 via rustup and the pinned plugin's Cargo dependencies cached:

```sh
tools/hetzner-sandbox/run.sh --scenario empty --smoke
tools/hetzner-sandbox/run.sh --scenario populated --smoke
tools/hetzner-sandbox/run.sh --scenario lost-create --smoke
node tools/hetzner-sandbox/check-bridge.mjs
```

By default the launcher looks for a Git checkout at `../cloud-plugin-hetzner`.
CI uses the pinned checkout at `.sandbox/cloud-plugin-hetzner` when present. The standalone command also accepts `--source /path/to/cloud-plugin-hetzner`.
Use a checkout containing commit `d9f2892c5853125a8ba392166f9dbbd3f6655f91`.
The launcher exports that commit's manifests and source into a temporary
directory, inserts the harness and replaces test-only authentication in that copy, runs
`cargo test --lib --no-run --frozen` and starts only the harness. Local
plugin changes are ignored. Cargo artifacts stay under `target/hetzner-sandbox`.
A missing commit, toolchain or crate is a setup error. Warm the dependency
cache separately in a trusted development environment.

Omit `--smoke` to keep the gRPC service open until Ctrl+C. Its readiness line
is JSON containing the ephemeral loopback origin, service name, installation
fixture ID and scenario. Each launch uses new loopback RPC and operator
keys. The Node bridge passes 32 random bytes as 64 hex characters over
the private stdin pipe before RPC startup. Keys never enter the environment,
Cargo output, command line, readiness JSON or UI. For a standalone direct
client, use `--rpc-stdin` and pipe a newly generated 64-character hexadecimal
value from the client to the launcher. Without it the standalone process
uses an internal key accessible only to its own probe. The Node bridge
maps UI installation `9007199254740993` to the plugin's fixture ID, rejects
other installations and SSH material, and never forwards browser headers.
It generates a request ID when the caller supplied no context. No operator
credentials are needed. Do not expose the listeners outside the developer
machine or send private data.

## Build a local provider edit

Only use a checkout whose Rust code and dependencies you trust. To test
uncommitted source, select the working directory explicitly. The default
and `--source` modes still use the pinned Git revision.

```sh
tools/hetzner-sandbox/run.sh --native-source ../cloud-plugin-hetzner --smoke
node tools/hetzner-sandbox/check-working.mjs
```

The first command takes a fresh snapshot of the local Hetzner library.
It copies `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` and regular Rust
files under `src/`. Hidden files, symlinks, deployment manifests, repository
Cargo settings, build output and environment files stay outside the copy.
The launcher accepts at most 8 MiB total, 1024 source-tree entries and 24
directory levels. It requires the existing test fixture layout and reserves
`src/sandbox.rs` and `src/tokens.rs` for the injected test harness.
Keep edits to the library. Standalone provider binaries and root build
scripts are outside this test profile. The selected toolchain and exact
locked dependencies must already be available offline.

The second command verifies the edit cycle with a temporary copy of the
pinned source. It intentionally triggers a compiler error and a linked-file
rejection. The original process must keep answering until a corrected
candidate reports readiness. A replacement starts fresh fixture state.
The test leaves the developer checkout untouched.

## Boundaries and evidence

The real `VirtualMachines` implementation, generated gRPC bindings, native
middleware and HTTP client run in one process against the plugin's own fake
Hetzner API. Both listeners bind to ephemeral IPv4 loopback ports. Requests
never use a production provider configuration. This checks local integration,
not real capacity, prices, IAM or live provisioning. The fixture models one
installation and two profiles, with synthetic capacity for the small profile.
Restart to reset all in-memory data. The `lost-create` scenario models a
successful create with a lost upstream response so a retry must reconcile
the VM without issuing another create.

The Node launcher creates its own POSIX process group and signals the
whole group at shutdown, including a running build. The native harness
also exits on EOF from the Node host. Git, rustup and Cargo run offline
with an allowlist of toolchain paths. The executable receives sandbox flags
only. A local Git checkout, Cargo cache, build scripts, toolchain and user
configuration must still be trusted. This developer tool provides fixture
isolation, not a container or OS network boundary. A forced kill during
compilation can leave temporary build files. The temporary source integration
depends on exact markers in the pinned test suite and fails on drift.

The smoke command checks readiness, rejection of both missing credentials
and the upstream static fixture key, the profile catalog,
initial state, repeated creates, the write count, observation and deletion.
The bridge test uses the generated Hetzner client over Connect, verifies
scope isolation and teardown, and exercises the lost-response scenario.
