# Memory cache provider

Bounded, process-local implementation of `cache::Cache`. Each instance keeps
up to 64 entries and evicts the one closest to expiry when it needs space.
TTL uses a monotonic timer. Restarts discard the cache.
