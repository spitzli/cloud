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

Inject an `Arc<dyn Cache>` into `PluginCache::new` when you start the
plugin. Use a private `MemoryCache` for one process or an operator-provided
`DragonflyCache` for data shared by replicas of the same installation.
Both use the same Rust API.

```rust
use spitzli_plugin_host::cache::PluginCache;
use std::time::Duration;

let cache = PluginCache::new(backend, "production", "example.backup.v1", "default")?;
let project = cache.project(authorized_project_id)?;
project.put("summary", summary_bytes, Duration::from_secs(30)).await?;
let cached = project.get("summary", 16 * 1024).await?;
project.delete("summary").await?;
```

Set the deployment, plugin and installation names from trusted configuration.
Use `project()` with the project already authorized for the current request.
Use `installation()` for shared values such as public provider metadata. Keys
include the deployment, plugin, installation and scope. On a miss or backend
failure, reconstruct the value from its source. For updates, commit to that
source before invalidating cached results. Concurrent readers can still refill
an old value, so use versioned keys when freshness must track a specific
resource revision.

An external process can bypass the Rust wrapper with its raw credentials.
On Dragonfly, provision a separate account for the plugin. Restrict its key
pattern to its `PluginCache::prefix()` plus `*` and its data commands to
`GETRANGE`, `SET` and `DEL`. Allow only the client handshake commands needed
by your Redis client and verify that the account cannot access Core or another
installation. If the process must be isolated from other tenants, use a
separate account scoped to the project's `project:<id>:` prefix and a separate
process for that tenant. The host still checks permissions before using cached
results. Provision cache credentials separately from the Core JWKS credential.
