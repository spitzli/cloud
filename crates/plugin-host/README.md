# Spitzli plugin host

The shared Rust host runs generated Tonic services and Axum health and
readiness routes on one private loopback listener. The host checks a
Core-to-plugin credential before dispatching gRPC. Plugin handlers still
validate their request payload, context and any domain-specific constraints.
Core authorizes the user's project action before calling the backend.

Register each generated service with a request size limit. The host supports
HTTP/1.1 probes at `/healthz` and `/readyz` and native HTTP/2 gRPC. Shutdown on
SIGTERM or Ctrl-C drains the listener with a bounded deadline. For isolated
network transport, place the host behind a private authenticated proxy until
the host supports a separately qualified remote TLS configuration.

See the [Project Status provider](../../examples/m5-project-status/provider/src/main.rs)
for the first implementation and `just test-extension-sdk` for its Core,
generated SDK and CLI qualification.

## Plugin cache

Plugins use the standard `cache::Cache` trait. Pass an `Arc<dyn Cache>`
to a plugin's service or a `&dyn Cache` to an individual handler. The host
can use a private `MemoryCache` for one process or an operator-provided
`DragonflyCache` shared by replicas of the same installation.

Build the binding in the host using trusted deployment configuration. For
project data, bind the project already authorized for the current request.

```rust
use cache::Cache;
use spitzli_plugin_host::cache::CacheBinding;
use std::time::Duration;

let binding = CacheBinding::new(backend, "production", "example.backup.v1", "default")?;
let cache = binding.project(authorized_project_id)?;
update_summary(cache.as_ref(), summary_bytes).await?;

async fn update_summary(cache: &dyn Cache, bytes: Vec<u8>) -> Result<(), cache::Error> {
    cache.put("summary", bytes, Duration::from_secs(30)).await
}
```

The binding applies the deployment, plugin, installation and project
prefix to every operation. Use `binding.installation()` for shared values
such as public provider metadata. On a miss or backend failure, reconstruct
the value from its source. For updates, commit to that source before
invalidating cached results. Concurrent readers can still refill an old
value, so use versioned keys when freshness must track a specific resource
revision.

An external process can bypass the Rust wrapper with its raw credentials.
On Dragonfly, provision a separate account for the plugin. Restrict its key
pattern to its `CacheBinding::prefix()` plus `*` and its data commands to
`GETRANGE`, `SET` and `DEL`. Allow only the client handshake commands needed
by your Redis client and verify that the account cannot access Core or another
installation. If the process must be isolated from other tenants, use a
separate account scoped to the project's `project:<id>:` prefix and a separate
process for that tenant. The host still checks permissions before using cached
results. Provision cache credentials separately from the Core JWKS credential.

## Installation secrets

For a standalone plugin, dedicate a private backend endpoint and a read-only
secret mount to one approved installation. The deployment operator selects
the directory and lists the individual filenames the service may read. Supply
only that installation's files to the process. A native plugin can also use its
operating-system permissions directly. Isolate mutually untrusted plugins in
different processes with different mounts.

A host can register a generated service with a local Tonic interceptor. This
example reads an operator-supplied directory and comma-separated list from the
plugin's deployment environment.

```rust
use spitzli_plugin_host::secrets::InstallationSecrets;
use std::path::PathBuf;
use tonic::service::interceptor::InterceptedService;

let directory = PathBuf::from(std::env::var_os("PLUGIN_SECRET_DIR")
    .ok_or_else(|| anyhow::anyhow!("missing plugin secret mount"))?);
let names = std::env::var("PLUGIN_SECRET_NAMES")?;
let secrets = InstallationSecrets::mount(&directory, names.split(','))?;
let service = EventConsumerServer::new(consumer).max_decoding_message_size(16_384);
let host = host.add_service(InterceptedService::new(service, secrets));
```

The host authenticates the RPC and removes its inbound credential. The inner
interceptor adds the installation's capability to local request extensions.
After validating the operation, the handler reads its own named credential.

```rust
let secrets = request.extensions().get::<InstallationSecrets>()
    .ok_or_else(|| tonic::Status::failed_precondition("missing plugin secret mount"))?;
let key = secrets.read("provider-key").await
    .map_err(|_| tonic::Status::unavailable("provider credential unavailable"))?;
provider.authenticate(key.expose()).await?;
```

For embedded code, construct the same capability at trusted startup and inject
it directly into the approved handler. Keep the installation choice, mount and
filenames under deployment control. User settings, protobuf configuration,
request metadata and API responses never need the secret bytes. Core remains
responsible for checking current installation admission and caller permissions
before dispatch. Disable admission before repurposing an installation endpoint.

Use a local filesystem with operator-owned directory ancestors and prevent
plugin writes to the mount. Each name identifies one direct child, starts with
an ASCII letter or digit and contains only ASCII letters, digits, dots,
underscores and hyphens. The limit is 64 distinct names of up to 128 bytes.
Provide regular files containing 1 to 65,536 bytes. The reader preserves binary
data and trailing newlines, rejects symlinks, and clears its buffer on drop.
Keep downstream copies and client logging under the same confidentiality rules.

To rotate a credential, finish writing a replacement file in the same directory
and atomically rename it over the listed filename. Each read opens the current
file. Removing it denies subsequent reads. Existing operations may finish using
bytes they already acquired. The directory itself stays pinned until restart.
Kubernetes Secret volume layouts that expose each key as a symlink require an
operator-controlled copy into regular files with the same atomic replacement
procedure.
