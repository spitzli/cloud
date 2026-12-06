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

`just test-dragonfly` checks the issuer key cache over loopback and over
TLS with a local CA. A second Core authenticates with the shared key set
while the issuer is unavailable. The test checks the entry TTL, rejects
expired tokens and verifies issuer fallback after corruption or shutdown.

The provider recovery test uses a loopback gRPC provider with persisted fixture
allocations. It delays one accepted response beyond the old deadline and loses
another response after committing the allocation. A reopened Core observes
the result and completes the original order with one allocation. Deleting the
app then releases its reservation.

`just test-docker` covers the first real M4 provider on an isolated Docker
daemon. It pulls two pinned images from a disposable local registry, observes
the running container, resumes after a provider restart before recording
readiness, replays the original receipt, observes the same container running
after a daemon restart, replaces the image, deletes the container and releases
quota. This profile supports one replica and private app ports.

The M4 identity test in `just test-zitadel` creates an app under the local test
issuer and switches the Core to Zitadel. A valid but unlinked Zitadel subject
is denied. After an explicit operator link, the same principal can read the app
and replay the original operation receipt. The test verifies one audit record,
the original actor and rejection of a subject already bound to another principal.

The Docker test also holds a real daemon pull behind a Unix socket test proxy.
An app with a cached image starts during the hold. Two requests for the same
digest share the pull. A delete and a newer generation finish before the hold
is released and survive the late pull.

## Baseline

One minimal debug run with one cold start and 100 sequential warm loopback health probes. Binary size 416,016,248 bytes including debug information. Idle RSS 26,852 KiB. Readiness in 127 ms with a 125 ms polling interval. Health response time p50 0.245 ms, p95 0.329 ms and p99 0.430 ms with zero request errors. This is a health and process footprint baseline. It does not measure customer RPC, queue or provider latency under load.

The Cedar proof of concept covers built-in allow and default deny, evaluation-error deny, tenant scope, team inheritance, a second Core connection, next-call revocation and an unknown plugin action. A representative list cost study and runtime plugin registration are open.

### PostgreSQL create load

On 6 December 2026, `just bench-postgres` ran three 128-create rounds for each
configuration with 24 concurrent clients targeting one project. The runs used
the native fixture provider, local PostgreSQL 18.6 and a debug server build on
the Ryzen 7 9800X3D. Each round started with a fresh Core and fixture database.
The table gives the median of the three per-round values.

| Metric | One Core | Two Cores |
|---|---:|---:|
| HTTP acceptance p95 | 246 ms | 354 ms |
| Queue wait p95 | 2,290 ms | 1,927 ms |
| End-to-end operation p95 | 2,301 ms | 1,947 ms |
| Completed operations per second | 35.7 | 38.0 |
| PostgreSQL lock waits logged above 5 ms | 862 | 1,876 |

Two workers drained a single project's queue sooner in this run. HTTP
acceptance latency and logged lock waits rose. This workload does not establish
production capacity. The next measurement should separate contention on the
project row from the shared Snowflake clock and repeat the run across projects.

The separate recovery case killed Core after it claimed work and replayed all
eight requests. It retained eight operations, eight fixture allocations and
eight reservations. The same workload passed after RLS with restricted roles.
In that rerun, median acceptance p95 was 419 ms with one Core and 623 ms
with two. Those runs were measured separately. The harness writes the latest
raw results to `target/postgres-load.json`.

`just test-api` applies migration 6 and exercises PostgreSQL Row-Level
Security with distinct API and worker logins. The test reuses one physical
connection across tenants, checks raw reads and cross-project writes,
verifies that commit and rollback clear the request context, and confirms
that the worker recovers jobs across projects. The API also boots and
provisions with production-style role grants after database restore.

`just test-zitadel` uses Chromium and a registered public native client to
exercise a dedicated Zitadel 4.15.0 Login V2 consent profile. Approval yields
a code for the read-only scope. Refusal returns `access_denied`. The test
rejects an additional scope, consent before login, a repeated decision, an
incorrect S256 verifier and reuse of a redeemed code. Callback state is
checked in each flow.

Over MCP, the same approved token cannot discover or read resources until
the subject has a Cloud binding and Cedar grant. It then reads its own
project and receives a typed denial for writes and foreign projects. Grant
revocation takes effect on the next discovery and direct call. Both Cloud
surfaces reject a JWT carrying both API and MCP audiences. Denied mutations
leave no persisted receipt.

## Remaining release gates

The fixture models one provider instance with a single capability. Existing operations retain their pinned instance during drain. General placement, manual reconciliation actions and declarative provider runtime installation remain open.

Further first-handoff evidence remains for exhaustive slow-consumer and malformed-input matrices, per-operation tracing and production profiling. Compatibility against a previously published contract begins with the first published baseline. Metrics, detailed recovery tooling and administrative grant automation are still limited. The checked-in workflow requires an available EU self-hosted runner.

## Local verification · 6 December 2026

`just check`, `just test-api`, `just test-zitadel`, `just test-dragonfly`,
`just test-docker` and `just bundle` passed on the working tree. A fresh Node
consumer installed the SDK from the extracted archive and connected to a
fresh local demo via TLS gRPC. The create call returned decimal IDs, the
operation reached `SUCCEEDED`, the app reached `READY`, and repeating the
request with the same idempotency key returned the same receipt.

A source-only copy passed a frozen Bun install and locked workspace build in
a fresh Debian build container. A separate Debian runtime container used that
binary and the packaged SDK to create, wait and replay against fresh PostgreSQL
18.6, and rejected a cross-tenant read. The same runtime smoke passed with
PostgreSQL 15. The database owner, API, worker and fixture each used their own
login. A fresh Debian 13 KVM guest with its own PostgreSQL 17 installation
passed the same SDK smoke test using only the Core binary, SDK and test
fixture copied into the guest.

## Next delivery

The local candidate tag `spitzli-cloud-v0.1.0-rc.1` points to `05f561cd`.
Its source export passed the full local API, Zitadel, Dragonfly and Docker
test runs. The archive's extracted `contracts` directory passed
`CLOUD_CONTRACT_BASELINE=/absolute/path/to/contracts just contracts-check`.
The deployed consent profile still requires qualification with the intended
MCP client before customer use.

`just test-zitadel` also qualifies local onboarding end to end. Chromium
approves the read scopes with Zitadel Login V2 and S256 PKCE. A separate
RMCP client negotiates the pinned protocol over TLS and discovers and calls
a private `GetStatus` extension. Consent alone and a token with only
`apps.read` leave the tool hidden. A project grant permits the read,
cross-project reads are denied, and revocation hides the tool again for the
same token. The provider receives exactly one read and both processes log
its Core-generated request ID without the credentials.

`just test-extension` builds the separately authored M5 project-status
descriptor, validates its checksum and declared bindings, then builds the
fixture provider and a generated gRPC client separately. It calls `GetStatus`
through REST, public gRPC, WebSocket and MCP over TLS without rebuilding Core.
It also verifies gRPC with REST disabled, WebSocket and MCP with REST and gRPC
disabled, and MCP discovery over local stdio. The built-in gRPC routes remain
available alongside the extension on an enabled gRPC listener.

The sandbox verifies default deny, explicit project grants under RLS, separate
provider approval and tenant isolation. The same WebSocket enforces the revoked
grant on its next command. MCP removes the tool from discovery and denies a
direct call on the next request. Discovery also checks the token scope, live
provider approval and principal-specific grant visibility. A denied request
makes no provider call. The gRPC test rejects unregistered methods, malformed
messages, oversized payloads and additional unary frames.

The test correlates Core and provider logs using the Core-generated request ID.
Core request logs include the validated project, resolved principal and outcome.
It checks the operator audit for installation, provider approval changes and
project grants. Synthetic credential and payload markers are absent from
captured logs, audit records and returned errors.

The lifecycle test registers a second provider, rejects removal of an active
instance, and routes new reads to the second instance on drain. A read already
admitted to the first instance finishes with its original provider. The test
approves a new same-descriptor revision alongside its predecessor, rolls back
with `restore-version`, and checks that retirement denies calls while retaining
the recorded approval for rollback. The audit captures the transitions.
The PostgreSQL API suite upgrades a populated version-8 installation and
checks provider state, revision, project grant and audit preservation.

`just test-extension-sdk` creates the independent project-status SDK and
contract archive. It installs this package and the shared SDK from separate
archives in a clean consumer and calls the extension with Node over gRPC and
with Chromium over WebSocket. The private fixture compares unauthorized
requests against unknown route and tool responses on all four transports.
The first profile covers read-only unary calls and same-descriptor upgrades.
Private-route checks cover response shape and disclosure, with timing
indistinguishability outside this evidence.

Customer workload logs are a separate feature. Give them a project- and
resource-scoped permission and verify tenant isolation, bounded history,
and slow-consumer handling before offering a live WebSocket stream.
