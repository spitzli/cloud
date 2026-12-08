# ADR 001 · First resource and trust boundaries

The new tree inherits the Apache-2.0 licensing decision, the contributor attribution and performance hypotheses below, and the Console technology handoff (React, Vite, TanStack Router/Query, Tailwind, Zod and Bun). The original history remains available for attribution. All application code and contracts in this tree are greenfield.

Use PostgreSQL and bounded `deadpool-postgres` connections over `tokio-postgres`. A project row serializes quota admission and founder/grant changes within one project. The acceptance transaction persists desired state, an operation, its idempotency key and the initial outbox and audit rows. Workers claim due rows with expiring fences and release their connection before calling the provider. Provider state lives in a separate fixture database. The fixture converges on a resource ID and monotonically increasing generation, so a lost acknowledgement can be retried. A terminal unknown outcome blocks new intent on that resource until reconciliation.

Use versioned Protobuf for customer and provider APIs. The binding manifest is the single source for the public mapping, IAM action and tool name. Build-time validation resolves bindings to the executable service descriptor. Use Protobuf JSON on REST, WebSocket and MCP. The TypeScript package re-exports its generated wire shapes through a maintained transport-neutral entry point.

The Core maps a verified external OIDC issuer and subject to its own principal. Access tokens must name the configured audience. MCP has a distinct audience and narrows each request through the token's action scope and current IAM permissions. Cedar evaluates built-in system roles on Core-owned projects. Provider authentication and capabilities have a separate contract and trust boundary. A fixture provider does not receive end-user credentials.

## Server layout

`apps/server/src/application` owns the API use cases and worker decisions.
`apps/server/src/transport` contains the public protocol adapters.
`apps/server/src/storage/postgres` contains PostgreSQL queries, migrations and
transactional Snowflake allocation. The composition root selects the adapters.
First-party provider implementations live under `providers`. The shared
provider contract and transport live in `crates/provider`.

The application depends on the `ControlStore` and `JobStore` ports. A store
must preserve authorization during acceptance, idempotency, quota reservation,
the outbox transaction and worker fencing. PostgreSQL is the current durable
store. A second store must pass the same contract scenarios before it is
selectable.

`apps/server/src/cache` holds the typed OIDC key-set cache. Dragonfly shares
issuer-scoped entries across Core instances and expires them within 30 seconds.
The verifier goes back to the configured issuer on a miss, an invalid entry or
an unavailable cache. Keep shared key data inside the verifier's trust
boundary. Core reads the cache backend from its YAML configuration and uses
the process-local adapter by default.
Application state, quota and IAM decisions come from PostgreSQL.

For Kubernetes-native batch workloads, Core owns durable intent and the
provider reconciles execution. The optional Kueue admission proposal is
deferred pending a native Job use case and a measured bottleneck.
[Batch admission ADR draft](adr/0002-kueue-batch-admission.md)

## Performance provenance

- Shared, bounded PostgreSQL pools and adaptive idle queue polling are concepts credited to `lejyfps` (commits `9351f710` and `4189b959`). Measure connection saturation and first-job latency before choosing production thresholds.
- Experiments deferred until relevant workloads exist: security-aware HTTP client reuse, adaptive readiness/deletion polling, bounded blocking verification, body admission, session-scoped inspection reuse, release codegen profiles, CMS caching, Console route splitting and static asset compression. These concepts are credited to `lejyfps` per the rebuild brief.

## Resource identifiers

New Cloud IDs are decimal strings backed by a fixed Snowflake layout with a
2026-01-01 UTC epoch, 41 timestamp bits, 10 reserved producer bits and 12 sequence
bits. The MIT-licensed `crates/maylily` contains the supplied Rust implementation.
`storage/postgres/snowflake.rs` calls its packing function with a shared PostgreSQL clock row under the
transaction that owns the ID. Replicas share allocator state. A clock rollback
keeps the previous timestamp and uses the remaining sequence space. At
exhaustion the transaction fails with a retryable unavailable error until the
database clock advances. The row serializes ID allocation across Core writes.
A restore must use a current allocator snapshot or resume writes after the latest
timestamp already issued from that database.

PostgreSQL and the fixture provider store resource and event identifiers as
positive `BIGINT` values. The API sends decimal strings so JavaScript preserves
all bits. Browser socket tickets are independent 256-bit random credentials.
