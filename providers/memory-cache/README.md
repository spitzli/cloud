# Memory cache provider

Bounded, process-local implementation of `cache`. Core uses it by
default. Each entry expires on a monotonic timer. Restarts discard the cache.
