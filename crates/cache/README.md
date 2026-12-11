# Cache

`cache::Cache` stores reconstructible byte values with a TTL. It supports
bounded reads, atomic replacement and idempotent deletion. A miss is
`Ok(None)`. Invalid input, oversized data, saturation, timeouts and
unavailable backends return typed errors. A timed-out mutation can already
have reached the backend. Cache operations provide no transactional fencing.

Both adapters accept nonempty keys up to 4096 bytes, values from 1 byte to
128 KiB and TTLs from 1 ms to 24 h. Reads specify their own limit within the
value bound. A backend can evict entries before their TTL.

Core assembles Memory or Dragonfly from its installation configuration.
Its OIDC verifier uses this cache for issuer signing keys and keeps a local
copy within the original freshness deadline. Plugin code can use the
[scoped Rust cache handle](../plugin-host/README.md#plugin-cache) with a
backend supplied by its runtime. IAM state, operation leases and one-shot
WebSocket tickets use durable storage.
