# Fixture hosting provider

A disposable hosting implementation for local acceptance tests. It records
test allocations in loopback PostgreSQL and can run in Core's `fixture`
profile or behind the separate `remote-provider` example. The release
distribution omits this provider.
