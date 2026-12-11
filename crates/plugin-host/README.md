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
