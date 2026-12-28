# Developing Spitzli Cloud

The detailed developer guide that used to be the root README.

[Website](https://spitzli.cloud) · [Documentation](https://docs.spitzli.cloud) ·
[Releases](https://github.com/spitzli/cloud/releases) ·
[Issues and feature requests](https://github.com/spitzli/cloud/issues)

Greenfield Rust control plane for app lifecycle operations. The local sandbox exercises Connect, native gRPC, REST, WebSocket and MCP against the same PostgreSQL state. Provider execution uses a native fixture or a separate gRPC process with its own PostgreSQL state. The first handoff uses synthetic resources.

## Backend composition

| Rust crate | Responsibility |
| --- | --- |
| [domain](../crates/domain/Cargo.toml) | Core app, operation and identity types and validation |
| [iam](../crates/iam/Cargo.toml) | Core permission evaluation with Cedar |
| [storage](../crates/storage/Cargo.toml) | Durable control-plane storage ports, implemented by [PostgreSQL](../providers/postgres/README.md) |
| [cache](../crates/cache/README.md) | Bounded reads and TTL writes for disposable bytes, implemented by [Memory](../providers/memory-cache/README.md) and [Dragonfly](../providers/dragonfly/README.md) |
| [file-storage](../crates/file-storage/Cargo.toml) | S3/SFTP placement configuration and object I/O port, implemented by [OpenDAL](../providers/opendal/Cargo.toml) for S3 and SFTP |
| [provider](../crates/provider/Cargo.toml) | Provider traits, gRPC clients and plugin registry |
| [plugin-server](../crates/plugin-server/README.md) | Shared gRPC and HTTP server for standalone plugin processes |
| [wire](../crates/wire/Cargo.toml) | Rust bindings generated from the Protobuf and transport contracts |
| [cloud-sdk](../crates/cloud-sdk/README.md) | Standalone public Rust SDK used by the CLI and external callers |
| [maylily](../crates/maylily/README.md) | Reusable ID generator |

The identity verifier owns JWKS issuer checks and the 30-second freshness
limit. The configured cache serves OIDC account, API and operator verification.
GitHub Actions workload verification uses a separate in-process cache.
The hosting test fixture lives in [providers/fixture](../providers/fixture/README.md).

The executable's composition root selects the adapters. Application services
and HTTP/RPC handlers use storage interfaces. The server library builds with
`cargo check -p server --lib --no-default-features`. The shipped executable
uses `postgres,runtime-adapters`; `fixture` adds the disposable provider.
Docker and Kubernetes expose provider libraries and standalone executables.

Configure `app_domains` to activate the
[App Domains plugin](https://github.com/cloud-plugin/app-domains).
App Domains, BuildKit, Docker, Kubernetes, RabbitMQ and Zitadel come from
the exact commits in [plugins.lock.json](../plugins.lock.json).
Run `just plugin-sources` before using Cargo directly in a fresh checkout.
The resolver prepares an ignored build directory. Make provider changes in
their own repositories, then update the Core pin.
The API and `domain-route-worker` bind App Domains to the active
hosting provider instance. An optional `hosting_instance` pins that installation. The
plugin checks the hosting v1 contract and the provider’s live `domain_routes`
capability at startup. The browser demo uses `mode: reservations_only` to
exercise hostname claims and DNS proofs with the fixture hosting provider.

The simple profile uses `database.backend: postgres`, a memory issuer-key cache
and a durable database event queue. RabbitMQ and Dragonfly remain selectable.
`providers/memory-queue` supplies bounded transient delivery within one process;
the durable outbox relay requires the database or RabbitMQ queue.
The optional [Spitzli Auth customer profile](../apps/auth/README.md) provides
Better Auth OIDC login by email code and matching Core/Console configuration.

## Quick start

Requirements are Docker on Linux, Rust 1.100.0, Bun 1.4.3, Node.js 24, PostgreSQL client tools, OpenSSL and Just.

```sh
just plugin-sources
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

The public Cloud RPCs use Connect-Rust on the HTTP listener. The same
procedure paths support Connect, native gRPC and binary gRPC-Web. The
optional separate `CLOUD_GRPC_LISTEN` address serves the same RPC router
for installations with a dedicated gRPC route. `CLOUD_GRPC_DISABLED=1`
disables both gRPC protocols and the separate listener. Connect remains
available on the HTTP listener.

Each API process opens up to 8 PostgreSQL connections. Set
`CLOUD_DB_POOL_SIZE` (1–64) to change this, and keep PostgreSQL's
`max_connections` above the total of all processes.

```sh
curl --cacert "$TEST_CA" -sS "$TEST_ORIGIN/spitzli.cloud.v1.Apps/ListApps" \
  -H "Authorization: Bearer $TEST_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"project\":{\"value\":\"$TEST_PROJECT\"}}"
```

Import `connectClient` from `@spitzli/cloud` in browsers or servers with `fetch`.
The REST bindings for Cloud RPCs in `contracts/http.json` use the Google
HTTP service configuration format. The same rules generate Axum route
bindings and the OpenAPI paths. Axum also serves WebSockets, webhooks and
HTTP-specific APIs. Providers continue to use an independent gRPC service.

- [TypeScript create and wait example](../packages/client/examples/create.ts)
- [Public API reference](https://docs.spitzli.cloud/api-reference)
- [Generated contracts](../docs/reference/README.md)
- [Local development and test profiles](https://docs.spitzli.cloud/developers/local-development)

The Spitzli vault holds project plans, architecture decisions, operations notes
and acceptance evidence.

Plugin authors start from [cloud-plugin/template](https://github.com/cloud-plugin/template). Its `cloud-plugin new` command creates a plugin, and `just test-plugin DIR PROVIDER` validates, installs and calls it against disposable Core state.

The plugin contracts, Rust Provider SDK and `@spitzli/ui` are developed in this repository. Independent plugins can pin public snapshots from the [Provider SDK](https://github.com/cloud-plugin/sdk) and [Spitzli UI](https://github.com/cloud-plugin/ui) repositories in the [plugin organization](https://github.com/cloud-plugin).

See [the verified Buf module inventory](buf-modules.md) for all releases. Plugins can import the public Cloud schema from [buf.build/spitzli/cloud](https://buf.build/spitzli/cloud) with a pinned commit in `buf.lock`. The plugin and provider interfaces are also available as [common](https://buf.build/spitzli/common), [hosting](https://buf.build/spitzli/hosting), [identity](https://buf.build/spitzli/identity), [queue](https://buf.build/spitzli/queue), [control](https://buf.build/spitzli/control) and [events](https://buf.build/spitzli/events). Run `just buf-public-check` to validate the public modules. `just buf-public-push` publishes them through an authorized Buf session.

The Core repository is the source of truth for the Protobuf files. Buf serves
the published modules and pinned dependencies for consumers. Keep RPC
documentation in leading comments immediately above each declaration so
Buf can attach the description to the method.

The Buf publish workflow is restricted to `main` and schema-related changes.
Set the `BUF_TOKEN` GitHub Actions secret to a limited-access Buf token
that can publish the Spitzli modules. The publisher uses a stable source URL
so repeating a push of identical module content reuses the same commits.


Run `just bundle` to build the contract and SDK archive in `target/`. The crate `provider` contains the typed Rust authoring API. `cargo build --locked -p remote-provider` builds the separately runnable gRPC provider example.

## Use the Rust CLI and SDK

Build `spitzli` with `cargo build --locked -p spitzli-cli`. The binary
supports native gRPC for apps, builds, and operations. Use a configured
native login client or a private token file. See the [CLI guide](../apps/cli/README.md),
the [generated command reference](../docs/reference/cli.md) and the
[standalone Rust SDK](../crates/cloud-sdk/README.md).

## Develop the console and plugin UI

Start the [SvelteKit console scaffold](../apps/console/ui/README.md) with
`bun run console:ui:dev` and the [Storybook workbench](../apps/ui/README.md) with
`bun run ui:storybook`. Build a plugin page using the
[Svelte release checklist](../examples/ui-only-plugin/README.md) as a starting point.

## Package releases

The [crates.io workflow](../.github/workflows/publish-crates.yml) and
[npm workflow](../.github/workflows/publish-npm.yml) publish individual packages
from version tags with Trusted Publishing. Match the package version in the
tag. Publish the Rust SDK before any CLI version that depends on it.

| Package | Tag prefix | GitHub environment |
| --- | --- | --- |
| `spitzli-cloud-sdk` | `crates/spitzli-cloud-sdk/v` | `crates-release` |
| `spitzli-cli` | `crates/spitzli-cli/v` | `crates-release` |
| `@spitzli/cloud` | `npm/cloud/v` | `npm-release` |
| `@spitzli/ui` | `npm/ui/v` | `npm-release` |

For each new package, publish the first approved version through a maintainer
account, then register `spitzli/cloud`, the matching workflow filename and
environment on its registry settings page. Enable direct publish in npm's
trusted publisher configuration. Restrict the release environments and tag
patterns to the release maintainers. Prerelease versions use npm's `beta`
tag. When a CLI beta depends on an SDK beta, update both its normal and
build dependency to that SDK prerelease and refresh `Cargo.lock`.

Run `cargo publish --dry-run --locked -p spitzli-cloud-sdk -p spitzli-cli`
to verify both crate archives together. Run `just bundle` for installable
npm package directories, or stage a single one with
`bash tools/package-npm.sh client target/npm-client` (use `ui` for the
UI library).

Use the [release checklist](../docs/releasing.md) to verify a Greenfield
candidate and record the results.

## Build a distribution

```sh
bun tools/distribution.ts plan distribution.example.yml
bun tools/distribution.ts build distribution.example.yml ./target/my-distribution
(cd target/my-distribution && sha256sum -c SHA256SUMS)
```

The builder uses a temporary checkout of the selected Core commit and its
pinned plugin sources. It emits the binaries, their configuration template,
process commands, Cargo lockfile, dependency license inventory, notices and
SHA-256 checksums. The source archive includes the exact Core revision and
the materialized plugin sources needed to rebuild it. See `SOURCE.md`
in the bundle for the build command and source publication instructions.
Builds default to release mode. Use `--debug` for local verification. Set
`revision` to the full Core SHA to require that exact checkout.

The default uses PostgreSQL, memory cache and the PostgreSQL event queue.
`hosting` can select an embedded Kubernetes adapter, a separate Kubernetes or
Docker binary, an external hosting endpoint, or no hosting. Enable
`app_domains` only with a hosting adapter that supports domain routes.
For an external adapter, declare `domain_routes: true` to select the feature.
Core checks the provider's actual advertised capability when it starts.
The file adapter selection enables the workspace File API and cleanup worker.
See [File Storage](https://docs.spitzli.cloud/guides/storage) for setup and provider requirements.

Fill in `cloud.yml` and provide each process with its own database credentials
and configuration. For embedded Kubernetes set
`CLOUD_EMBEDDED_KUBERNETES_CONFIG` to the Kubernetes provider configuration
path and set the matching `CLOUD_PROVIDER_INSTANCE` for API and workers.
Use `./start combined` for API plus provisioning in one process or run
`./start api` and `./start provisioning` independently. Domain routing and
event workers have their own process roles. The launcher uses its bundle
directory as its working directory. Use absolute paths for external configs.


## Contribute and report security issues

See [CONTRIBUTING.md](../CONTRIBUTING.md) to build the Greenfield branch and
submit changes. Use [SECURITY.md](../SECURITY.md) for private vulnerability
reports.

## License

Core uses AGPL-3.0-only. Public contracts, SDKs and reusable plugin tooling
use Apache-2.0. See the [component license map](../LICENSING.md).

## Start from the installed CLI

Use `spitzli doctor`, then `spitzli plugin create my-plugin`, `cd my-plugin`
and `spitzli plugin dev`. This creates a SvelteKit page and runs the web
build and preview on Bun. Use `spitzli sandbox start --all` for a separate
background API sandbox. [CLI reference](../apps/cli/README.md#local-plugin-development)
covers SDKs, the private control socket and the Rust extension path.

## Develop a plugin from the Cloud checkout

Use the [plugin workbench](../packages/sandbox/README.md) to work on a
screen before provisioning infrastructure. For the full walkthrough, see
[Create a plugin](https://docs.spitzli.cloud/developers/create-a-plugin).

### Choose the integration point

| Task | Entry point | Test |
| --- | --- | --- |
| Add one authorized project read | [Rust extension template](https://github.com/cloud-plugin/template) | `just test-plugin DIR PROVIDER` |
| Build a project page without a backend | [Svelte checklist](../examples/ui-only-plugin/README.md) | `just test-extension` |
| Write a trusted host component | [Plugin context](../packages/plugin/README.md) | `bun test packages/plugin` |
| Implement a provider adapter | [Service catalog](../packages/providers/catalog.json) and [input contracts](../packages/providers/sources.json) | `bun run plugins:test` plus adapter integration tests |
| Exercise the actual VM provider against fake infrastructure | [Native sandbox](../tools/hetzner-sandbox/README.md) | `node tools/plugin-dev/check.mjs --native --rust-client` |

### Start with a synthetic request

Start both the Svelte lab and the workbench with `bun run dev`. For a
custom screen, use `bun run plugin:lab stripe` or another generated SDK ID.
See [one-command development](../packages/sandbox/README.md#one-command-development)
for source paths, handler resets and error recovery.

To start only the static workbench, run `bun run plugin:all --port 4400` from the repository root. Open
`http://127.0.0.1:4400/?plugin=hetzner`. Select **VirtualMachines.ListProfiles**
and submit an empty object. Use **Client example** to switch between the
Connect-Web and Node implementations. Your UI receives its destinations from
the host. Keep route prefixes, role checks and provider credentials out of
individual components. Preserve the existing isolated frame handshake for
third-party UI contributions.

### Scaffold and validate an independent provider

Run the following from the repository root after installing the workspace
dependencies. It creates a new plugin under a temporary directory. Buf
resolves the template's pinned Cloud schema. The Core test needs Docker.

```bash
export CLOUD_ROOT="$PWD"
export PATH="$CLOUD_ROOT/node_modules/.bin:$PATH"
export WORK="$(mktemp -d)"
git clone https://github.com/cloud-plugin/template.git "$WORK/template"
cd "$WORK/template"
git checkout --detach 7bf0eb0eb3a6408ac9773b45dd5cbc7d68f2d3b2
cargo run --locked -p cloud-plugin -- new ../invoice-status \
  --namespace acme.invoices.v1 --name "Invoice status" --version 0.1.0
cd ../invoice-status
cargo test --locked
cargo run --locked -p cloud-plugin -- descriptor --check
cargo build --locked -p invoice-status-provider
cd "$CLOUD_ROOT"
just test-plugin "$WORK/invoice-status" "$WORK/invoice-status/target/debug/invoice-status-provider"
```

The generated `Read` takes one typed project ID. The manifest declares its
permission and maps the read into Core's supported transports. If a schema
changes, regenerate its descriptor before validation. Check provider
approval and the project grant separately from local UI rendering.

### Add a service to the workbench

1. Review the upstream commit and its transport. For Protobuf, add the
   contract and its Buf module, then update [the generator](../tools/plugin-sdks.mjs).
   For a local action, route a fixture through
   [the workbench inventory](../tools/plugin-dev/organization.ts).
2. Keep the fixture state inside a factory. Register typed handlers in
   [the sandbox](../packages/sandbox/src/index.ts). Cover a default read,
   a denied request, reset and any revision or retry rules. Leave unsupported
   methods unimplemented. Use synthetic data with no upstream fallback.
3. Run [the SDK generation checks](../sdk/README.md) and
   `node tools/plugin-dev/check-all.mjs`. Verify the intended example with
   the browser, then test the real provider separately.
4. In the public docs checkout, add the guide under `plugins/`, link it
   from the catalog and navigation, and run `node scripts/plugin-reference.mjs
   "$CLOUD_ROOT" --write`. Regenerate the public REST, WebSocket and MCP
   downloads through the separate reference importer.
