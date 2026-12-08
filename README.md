# Spitzli Cloud

Greenfield Rust control plane for app lifecycle operations. The local sandbox exercises native gRPC, REST, WebSocket and MCP against the same PostgreSQL state. Provider execution uses a native fixture or a separate gRPC process with its own PostgreSQL state. The first handoff uses synthetic resources.

## Quick start

Requirements are Docker on Linux, Rust 1.98.1, Bun 1.4.3, Node 22+, PostgreSQL client tools, OpenSSL and Just.

```sh
bun install --frozen-lockfile
bunx --no-install playwright install --only-shell chromium
just check
just test-api
just test-zitadel
just demo
```

Run `just demo-ui` for the local browser test console. It starts disposable
Core databases and uses two synthetic workspaces. Open the loopback URL
printed by the sandbox. `just test-demo-ui` runs the browser checks headlessly.

The API-only `just demo` prints its TLS address and the location of a private environment file containing synthetic credentials. Source that file to call the API locally. The sandbox owns its temporary containers and removes them on shutdown.

```sh
curl --cacert "$TEST_CA" "$TEST_ORIGIN/healthz"

curl --cacert "$TEST_CA" -D - -X POST "$TEST_ORIGIN/v1/projects/$TEST_PROJECT/apps" \
  -H "Authorization: Bearer $TEST_TOKEN" \
  -H "Idempotency-Key: demo-job-001" \
  -H "Content-Type: application/json" \
  --data '{"name":"hello-cloud","image":"registry.example/hello@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'
```

Follow the `Location` response header with the same bearer token. Retry a lost create response with the same key and intent. The browser SDK gets a one-use ticket from the same origin. A WebSocket subscription resumes from its last processed operation cursor.

- [TypeScript create and wait example](packages/client/examples/create.ts)
- [Public API reference](https://docs.spitzli.cloud/api-reference)
- [Generated contracts](docs/reference/README.md)
- [Architecture and provenance](docs/architecture.md)
- [Rebuild plan](docs/SPITZLI_CLOUD_REBUILD_PLAN_V2.md)
- [Configuration and recovery](docs/operations.md)
- [Acceptance evidence](docs/acceptance.md)

Plugin authors start from [spitzli/cloud-plugin-template](https://github.com/spitzli/cloud-plugin-template). Its `cloud-plugin new` command creates a plugin, and `just test-plugin DIR PROVIDER` validates, installs and calls it against disposable Core state.

Run `just bundle` to build the contract and SDK archive in `target/`. The crate `provider` contains the typed Rust authoring API. `cargo build --locked -p remote-provider` builds the separately runnable gRPC provider example.
