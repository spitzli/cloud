# Dragonfly cache provider

`DragonflyCache` implements `cache_contract::Cache` over the Redis protocol.
The server selects it through `cache.backend: dragonfly`. The adapter enforces
bounded reads and TTL writes. Core's identity verifier owns the JWKS record
format and its issuer and freshness checks.

Set `cache.url` and `cache.password_file` in the installation YAML. Use
`rediss://` for remote connections. Plain Redis transport is limited to
loopback IPs. Use an account that can access only this installation's cache
keys. Treat write access to signing-key entries as part of the verifier’s
trust boundary. A cache outage causes OIDC verification to fetch keys from the issuer.

Run `just test-dragonfly` for loopback and TLS integration tests.
