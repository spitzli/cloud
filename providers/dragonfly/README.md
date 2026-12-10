# Dragonfly JWKS cache provider

`DragonflyJwksCache` implements `cache_contract::JwksCache`. The server binary
selects it from the existing `cache.backend: dragonfly` configuration and injects
it into identity verification. Redis connection and serialization code live here;
the server library depends only on the cache contract.

Connections require authentication and TLS, except for loopback IP connections.
Reads and writes have a 250 ms timeout; failures become misses or best-effort
write failures. Entries retain their exact issuer and absolute validity interval,
are bounded to 70 KiB, and cannot remain valid for more than 30 seconds. Cache
contents must be trusted, as they supply signing keys to the verifier.

Run `cargo test -p dragonfly-cache-provider` for transport configuration and
cached-entry validation. These unit tests do not require a running Dragonfly.
