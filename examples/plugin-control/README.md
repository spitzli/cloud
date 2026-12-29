# Private operator gateway fixture

[demo.proto](demo.proto) describes the wire messages of a small greeting
action and its settings. The loopback service uses the existing private
PluginAction transport with the operator gateway's authenticated context.
It has no network dependencies and performs no external side effects.

Build from the root of the Cloud checkout:

```sh
cargo build --offline --locked -p server --example plugin-control-demo --example plugin-control-transports
cargo test --offline --locked -p server --example plugin-control-demo
protoc -I examples/plugin-control --include_imports --descriptor_set_out=/tmp/notes-descriptor.bin examples/plugin-control/demo.proto
```

Provide PLUGIN_INSTALLATION as a canonical positive decimal ID, PLUGIN_LISTEN
as a private loopback socket and PLUGIN_GATEWAY_TOKEN as a dedicated private
fixture credential. Launch `target/debug/examples/plugin-control-demo`.
The externally visible operation is greet, with the notes.greet permission,
installation scope and a required operation ID. The action messages are
example.notes.v1.Input and example.notes.v1.Output. Set prefix through
example.notes.v1.Settings in the approved configuration.

After activating the release with prefix "Hallo " (including the trailing
space), run `target/debug/examples/plugin-control-transports` in the same
local test. It takes PLUGIN_INSTALLATION, PLUGIN_CORE_URL (loopback HTTP/2)
and PLUGIN_ACCESS_TOKEN (short-lived test staff access). Keep the provider
credential separate. It checks that both anonymous RPCs fail, reads the
installation revision from the catalog, and exercises the authenticated
Dispatch RPC. It expects exactly "Hallo Tonic".

A fixture process keeps at most 1,024 results. Use a fresh process for each
test. Real providers must persist results alongside their external effect
journal and reconcile unknown outcomes. The unit test covers action and
operation binding, prefix changes and conflicting duplicate inputs.

Run `just test-plugin-control` to exercise the [operator CLI](../../apps/cli/README.md#operator-addons)
against this provider and Core. The test activates the installation using a
short-lived MFA proof, discovers `greet`, invokes it and verifies an exact
retry with the same operation ID. It uses disposable test credentials.

## Native lifecycle RPCs

Use `spitzli.plugin.control.v1.PluginControl` on Core's private operator
listener. Each call checks a named staff identity. Writes also require the
same fresh MFA proof as the private operator dispatcher. Install uses
`idempotency_key` and resolves the exact scope, plugin ID, version and
manifest digest. If several deployment approvals match, select one with
`x-spitzli-installation-id`. A conflicting selector is rejected.
ChangeInstallation and ReplaceConfiguration require a fresh
`x-spitzli-operation-id` for each intent, 32 lowercase hexadecimal characters.
Retry an unchanged intent with its original operation ID. The optional
request context carries correlation only. Core issues its own audit ID.

ReadInstallation and ReadConfiguration use one shared revision per bound
scope. Install starts disabled at revision 1 with approved default settings.
Configuration writes check the entire pinned schema, descriptor hash,
Any type URL, allowed fields, scope, revision and secret aliases. During
an upgrade supply one migration replacement for a changed schema. When
the same schema is retained the caller may omit the migration. New grants
must be explicitly activated. A later revision cannot stand in for the
result of a concurrent write. ABORTED requires reading current state.

Run all five RPCs locally from the Cloud root with a disposable Docker
database, Python grpcio and protobuf, protoc, Bun and the built binaries:

```sh
cargo build --offline --locked -p server --bin server --example plugin-control-demo --example plugin-control-transports
python3 tests/plugin_control_native.py
```

The test builds temporary Python message bindings, starts the existing
local identity fixture and checks MFA, revision conflicts, wrong scopes,
undeclared input fields, deployment selection, replay, upgrade, dependency
replacement and tombstones. It uses no existing customer installation.

## Package and verify

From the repository root, after building the fixture and its descriptor:

```sh
just package-plugin examples/plugin-control/release.json target/debug/examples/plugin-control-demo /tmp/notes-descriptor.bin target/notes-v1
```

The destination must be new. The helper copies the binary and descriptor,
writes a release file and prints its path and SHA-256 digest. The approval
file lives outside this bundle. Bind it as described in the
[deployment guide](../../contracts/spitzli/plugin/control/GATEWAY.md).
For the demo use a loopback socket, installation 123, a dedicated credential
and the notes.greet grant. The complete integration test builds and loads
a fresh copy of the package and creates disposable databases. It requires
Node 24, Bun, Chromium, protoc, Python 3.11+ with grpcio, protobuf and
websockets 15.0.1, psql 19, Docker with postgres:19.0-alpine, OpenSSL and socat.
The WebSocket client uses `proxy=None` to keep both test connections on
loopback. With Python's venv module, grpcio and protobuf installed by your
system package manager, run the same checks as CI from the repository root.

```sh
python3 -m venv --system-site-packages target/plugin-control-venv
target/plugin-control-venv/bin/python -m pip install websockets==15.0.1
docker pull postgres:19.0-alpine
PATH="$PWD/target/plugin-control-venv/bin:$PATH" just test-plugin-control
```

The test issues short-lived local staff identities. It verifies descriptor
pins, scope retirement, MFA, secret aliases, concurrent retries, restart,
upgrade, rollback, signed webhooks and transport parity. It makes no
third-party provider requests. The local WSS test terminates TLS with socat.
