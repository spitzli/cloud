# Dragonfly cache provider

`DragonflyCache` implements `cache::Cache` over the Redis protocol. It uses
bounded `GETRANGE`, atomic `SET ... PX` and idempotent `DEL`. Each adapter
admits up to 32 simultaneous operations. Each operation owns one pooled
connection and has a total timeout of 250 ms. Timed-out or cancelled
operations drop their connection. Connection establishment is serialized
and a failed attempt starts a short cooldown before opening a new socket.

Core selects this adapter through `cache.backend: dragonfly`. Configure
`cache.url`, `cache.password_file` and `cache.integrity_key_file` in the
installation YAML. Use regular secret files mounted read-only with mode
`0400` or `0440` when the service uses a dedicated group. The password file
is limited to 4 KiB. Run `server --config cloud.yml check-config --runtime-secrets`
to validate mounted cache and RabbitMQ credentials locally. The integrity key file contains exactly 32 random raw bytes,
generated for this deployment. Mount the same file on all Core replicas that
share this cache. Schedule a rolling restart when rotating these files and
expect issuer reloads while replicas switch integrity keys. Remote connections
use certificate-validated `rediss://`; plain Redis transport is limited to loopback IPs.

Core authenticates shared signing-key records with that key and rejects records
without a valid tag for the requested issuer key. The local copy uses the
original expiration and a monotonic deadline. Core coalesces cache misses and
reloads from the issuer during cache failures. If both sources are unavailable,
authentication cannot continue after the valid copy expires.

Use a dedicated cache for Core and a separate backend for plugins. If plugin
installations share a backend, use separate accounts with verified key and
command restrictions. A key ACL limits access, while dedicated backends also
isolate memory and eviction. See the [plugin cache guide](../../crates/plugin-server/README.md#plugin-cache).

Give each backend a memory ceiling and cache eviction policy. Monitor
backend memory, latency and eviction rates, and alert on Core's
rate-limited `component=jwks_cache` warnings.

Run `just test-dragonfly` for the shared-cache, outage, TLS and ACL tests.


## Independent Pub/Sub role

Inject a `DragonflyPubSub` binding into a plugin that needs disposable,
live notifications. Construct it from an authenticated backend URL obtained
from the installation's private configuration. Select the backend and its
credentials independently of Core's JWKS cache.

```rust
use dragonfly_cache_provider::pubsub::DragonflyPubSub;

let bus = DragonflyPubSub::new(&secret_backend_url, "prod", "example.signal", "one")?;
let mut updates = bus.subscribe("updates").await?;
bus.publish("updates", b"refresh").await?;
let signal = updates.recv().await?;
```

The deployment, plugin and installation qualify each exact topic name.
Limit backend access at the deployment boundary. On a shared instance, use an
installation-specific account and a channel ACL matching the binding prefix,
with only the Pub/Sub commands it needs. A dedicated backend also isolates
memory and traffic. Message
bodies are limited to 4 KiB, with up to 32 subscriptions per binding and
32 queued messages per subscription. Overflow or disconnect ends a
subscription with a typed error. Reopening it receives new publications.
The subscriber count returned by publish is advisory. Use the durable
event queue for messages that must survive disconnect or restart.

The Dragonfly sandbox tests the Pub/Sub contract in both loopback and
certificate-validated TLS modes, including channel ACLs and credential rotation.
