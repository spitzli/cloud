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
