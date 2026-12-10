# JWKS cache contract

`cache-contract` defines `JwksCache`, the verifier's 30-second `JWKS_TTL`, and
the default single-entry `MemoryJwksCache`. Consumers inject `Arc<dyn JwksCache>`.
It has no dependency on the server or an external cache implementation.

A cache miss or unavailable backend falls back to the issuer. Implementations
are inside the verifier's trust boundary: keys must match the exact issuer and
must expire within the requested TTL. The memory implementation measures elapsed
time with a monotonic clock.

Run `cargo test -p cache-contract` for issuer isolation and expiry checks.
