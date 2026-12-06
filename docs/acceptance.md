# Acceptance evidence · 0.1.0

All evidence is from Linux x86-64 on a Ryzen 7 9800X3D, Rust 1.98.1, Bun 1.4.3, Node 22.22.3 and disposable PostgreSQL 18.6. Product examples use synthetic data and the persistent fixture provider.

| Gate | Executable evidence |
|---|---|
| M0 · Foundation | A temporary source-only copy passed frozen Bun install, reference validation and a locked workspace build. The standalone minimal build was built separately. `just baseline` runs the minimal binary without an issuer or any provider. |
| M1 · Contracts | `just contracts-check docs-check` compares clean regeneration and validates OpenAPI 3.1, AsyncAPI 3, MCP schemas and digests. `just test-api` uses Chromium WSS through Nginx with disconnect/replay and Node native binary gRPC through the same reverse proxy. Type checks cover missing create input and distinct project, app and operation types. |
| M2 · Durable Core | `durable_workflow_rollback_contention_and_lease_recovery` forces a rollback after quota and resource writes, retries 12 concurrent identical requests, loses a worker after the external effect and checks the fence, one provider allocation and cursor order. It reads through a second Core DB adapter and proves team inheritance, tenant denials and immediate grant revocation. `just test-zitadel` verifies actual Zitadel 4.15.0 JWTs for two tenants, the wrong-audience deny, scoped MCP discovery, a permitted read and a blocked mutation. |
| M3 · Public transports and external provider | `just test-api` checks REST-origin replay through native gRPC and MCP, mutations from each transport, native and gRPC provider runs, typed terminal states and filtered MCP discovery. The SDK and browser perform provisioning with REST product routes disabled. REST accepts an independent mutation with gRPC disabled. MCP stdio and Streamable HTTP exercise revision 2026-07-28. The same private provider conformance test checks inspect, validate, ensure, observe and delete over both native calls and gRPC. The same suite stops the standalone provider, verifies a durable retry, restores both databases to empty targets and verifies that drain stops new placements while a restored app can still update. |

The Snowflake suite verifies decimal IDs through all four interfaces and
checks the shared PostgreSQL clock across Core instances and during sequence
exhaustion.

The provider recovery test uses a loopback gRPC provider with persisted fixture
allocations. It delays one accepted response beyond the old deadline and loses
another response after committing the allocation. A reopened Core observes
the result and completes the original order with one allocation. Deleting the
app then releases its reservation.

## Baseline

One minimal debug run with one cold start and 100 sequential warm loopback health probes. Binary size 416,016,248 bytes including debug information. Idle RSS 26,852 KiB. Readiness in 127 ms with a 125 ms polling interval. Health response time p50 0.245 ms, p95 0.329 ms and p99 0.430 ms with zero request errors. This is a health and process footprint baseline. It does not measure customer RPC, queue or provider latency under load.

The Cedar proof of concept covers built-in allow and default deny, evaluation-error deny, tenant scope, team inheritance, a second Core connection, next-call revocation and an unknown plugin action. A representative list cost study and runtime plugin registration are open.

## Remaining release gates

The fixture models one provider instance with a single capability. Existing operations retain their pinned instance during drain. General placement, manual reconciliation actions, declarative provider runtime installation, real non-Kubernetes provisioning and identity portability require later milestones.

Further first-handoff evidence remains for a clean-host smoke, exhaustive slow-consumer and malformed-input matrices, per-operation tracing and production profiling. The Zitadel fixture uses machine-account OAuth client credentials. Interactive MCP client onboarding with user consent and PKCE remains open. Compatibility against a previously published contract begins with the first published baseline. Metrics, detailed recovery tooling and administrative grant automation are still limited. The checked-in workflow requires an available EU self-hosted runner.

## Next test session · 6 December 2026

- Start a fresh demo and repeat the Snowflake create flow. Follow the receipt to `OPERATION_STATE_SUCCEEDED`, then replay the same key and payload and check that both IDs match. The manual run on 5 December reached `202 Accepted` and returned decimal IDs.
- Run `just check`, `just test-api` and `just test-zitadel` from the saved branch. Record any differences from the existing evidence.
- Finish the local verification before moving on to M4. The first M4 candidate is an isolated Docker daemon with a create, observe, update and delete test. A replay must leave exactly one container for the app. Interactive MCP onboarding with PKCE is still open under M3.
