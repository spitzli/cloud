# Plugin SDK development and releases

The [generated catalog](../packages/providers/catalog.json) maps package IDs
to service names. [Sources](../packages/providers/sources.json) records the
Protobuf files for each contract. The generators consume the same Buf inputs.
The existing public Cloud client remains `@spitzli/cloud`. The plugin packages
are generated contracts for local UI development and authorized service code.
They do not expose new provider endpoints on the public Cloud API.

## Choose a client

- Browser with an injected Connect transport or local mock: see
  [sandbox](../packages/sandbox/README.md) and [host context](../packages/plugin/README.md).
- Node 24 on a trusted host can use the native HTTP/2 client:

```ts
import { createClients } from "@spitzli/hetzner/node";
const { virtualMachines } = createClients({ baseUrl: process.env.LOCAL_GRPC_URL!, defaultTimeoutMs: 5000 });
const profiles = await virtualMachines.listProfiles({});
```

- Rust with the local crate dependency `spitzli-hetzner = { path = "sdk/rust/hetzner" }`
  and a Tokio runtime can use the same local gRPC listener:

```rust
use spitzli_hetzner::{VirtualMachinesClient, CatalogRequest};
async fn profiles(url: String) -> Result<(), Box<dyn std::error::Error>> {
    let mut vm = VirtualMachinesClient::connect(url).await?;
    let result = vm.list_profiles(CatalogRequest {}).await?.into_inner();
    println!("{} profiles", result.profiles.len());
    Ok(())
}
```

The service name for Hetzner is VirtualMachines. The Stripe package exposes
both the Stripe operator Billing service and the billing provider Payment
service. The billing package uses the action schemas in requests.json for
the JSON bytes inside its RPC messages. A package for a contract family
does not certify that a legacy plugin implements the new RPCs. The source
mapping is explicit. Plugins without a matching service need a contract
before they can get a typed SDK.

## Boundaries

Keep private operator and provider listeners behind the host. A production
host checks the session, tenant, installation, release and granted actions.
It supplies a restricted browser transport or a projected API. Keep provider
tokens and privileged request fields server-side. The existing untrusted
iframe plugin bridge has no additional permissions. No live gateway is added.
The local test panel uses synthetic data and trusts local processes.

## Regeneration

Use Node 24, Bun 1.4.3 and Rust 1.100.0. Add new operator and provider
contracts under contracts/spitzli and register their Buf module. Configure
product aliases in tools/plugin-sdks.mjs. Implement the fixture factory
and register it in packages/sandbox/src/index.ts. Verify the advertised
methods and unknown-method behavior.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run plugins:generate
bun install --ignore-scripts
bun run plugins:check
bun run plugins:test
bun run plugins:pack
cargo package --locked --workspace --manifest-path sdk/rust/Cargo.toml
node tools/plugin-dev/check.mjs --native --rust-client
```

The npm pack check compiles the helper packages and installs all tarballs
in a disposable offline consumer. See target/plugin-sdks/manifest.json for
archive names and integrity hashes. Rust crates embed service-filtered
descriptors and compile tonic clients without an installed protoc. The
archives go to sdk/rust/target/package/. Use --allow-dirty only for local
pre-commit testing. Release CI requires a clean checkout.

See [plugin repository automation](ORG-RELEASE.md) for individual plugins and [SDK release instructions](RELEASE.md) for registry setup and retries.
