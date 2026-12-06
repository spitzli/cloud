# Configure and operate the headless sandbox

The Core applies its versioned schema on startup and holds an eight-connection bounded pool. Core and fixture use separate databases and need PostgreSQL 15 or newer. Use local TCP or Unix sockets. Protect credentials with OS-level access controls. Enable a TLS reverse proxy for remote use. The proxy must forward HTTP/2 gRPC trailers, the MCP Host and WebSocket upgrade headers. Keep the two Core listeners on loopback. A same-origin proxy can serve a Console and forward only the configured API routes.

| Setting | Meaning |
|---|---|
| `CLOUD_DSN` | Required local PostgreSQL connection string. Secret. |
| `CLOUD_ISSUER` | Exact OIDC issuer. HTTPS or loopback HTTP. Omission enables the health-only profile. |
| `CLOUD_API_AUDIENCE` and `CLOUD_MCP_AUDIENCE` | Required with issuer. Distinct resource audiences for API and MCP. |
| `CLOUD_PUBLIC_ORIGIN` | Exact origin for WebSocket browser checks and MCP metadata. Defaults to the HTTP listener origin. |
| `CLOUD_HTTP_LISTEN` and `CLOUD_GRPC_LISTEN` | Loopback addresses. Default ports 8080 and 8081. |
| `CLOUD_REST_DISABLED`, `CLOUD_GRPC_DISABLED` | Set either to `1` to omit that product surface. WebSocket tickets are independent. |
| `FIXTURE_DSN` | Native provider DB or remote fixture process DB. Secret. Requires the `fixture` build feature in Core for native execution. |
| `CLOUD_PROVIDER_INSTANCE`, `CLOUD_PROVIDER_DRAIN` | Stable pinned instance identifier (default `reference-container-v1`). Drain with `1` to stop new placements while existing resources remain manageable. |
| `CLOUD_PROVIDER_ENDPOINT`, `PROVIDER_TOKEN` | Private gRPC endpoint and scoped provider credential. Omit the Core's `FIXTURE_DSN` when using this binding. |
| `PROVIDER_LISTEN` | Loopback address required by the standalone fixture binary. |
| `CLOUD_MCP_TOKEN` | Scoped bearer credential for the stdio process. Secret. |

`server bootstrap SUBJECT QUOTA` prints a new project ID and creates a project with an explicitly bound first deployer and writes an audit row. Run it from a trusted host using the canonical issuer and subject. New project, app, operation and event IDs are decimal strings representing positive signed 64-bit IDs. All operations use the existing server-owned project binding. Configure viewer and deployer grants against that project. DB administrators performing grant changes should lock the project row first and audit the change in the same transaction. The bootstrap command is the current administrative entry point.

The verifier uses the configured issuer's own discovery and JWKS endpoint, RS256, expiry and audience. Configure Zitadel to issue JWT access tokens and add the project audience to the authorization request. MCP discovery at `/.well-known/oauth-protected-resource/mcp` supplies the exact resource and issuer. Authorization must yield a JWT for the MCP audience with the requested action names in the space-separated `scope` claim. Core checks that scope and live project IAM on every MCP data call. The disposable Zitadel qualification creates a pre-access-token action for a synthetic read-only client and verifies that the Core enforces the resulting scope. Configure equivalent issuer-side delegation for each client you onboard. Use `server mcp-stdio` with the MCP credential for local clients.

## Errors, events and retries

`FailureCode` is defined in [cloud.proto](../contracts/spitzli/cloud/v1/cloud.proto). REST uses Problem Details with a `failure` member, gRPC status details encode the same Protobuf `Failure`, WebSocket sends a correlated `error` frame, and MCP covers domain failures with an `isError` tool result.

Idempotency keys are scoped to project, principal and action. The prototype retains receipts and event history for the lifetime of the database. Cursor zero starts replay and a cursor ahead of the latest event returns `CURSOR_INVALID`. A terminal or canceled watch leaves the provisioning operation intact. Reconnect with a new one-use ticket and the last processed cursor. Socket frames are limited to 16 KiB, each socket supports one watch, and stalled writes close the socket. Renew identity by reconnecting after its token expires.

An event records pending acceptance, a running worker attempt, a pending retry or a terminal result. Cursors are per operation, and each event has a stable event ID. One reservation covers each app until the provider confirms deletion. The worker observes before retrying an uncertain delivery. A provider that reports progress is polled until it confirms the generation. Automatic mutations have a budget of four worker attempts. If that budget runs out without confirmation, the Core keeps the reservation, marks the outcome unknown and continues read-only checks against the pinned provider. Fetch the operation again or replay from the last cursor to see a later resolution.

The worker accepts a later confirmation only for the requested generation and state. If the provider cannot confirm the effect, the record remains blocked and an operator should inspect the allocation by Core resource ID before intervening.

To inspect the queue without customer content:

```sql
SELECT state, count(*), max(attempts), min(due)
FROM operations GROUP BY state ORDER BY state;

SELECT count(*) FROM operations WHERE state = 2 AND lease_until < now();
```

Stop the Core and its worker before a coordinated backup or restore. Snapshot both Core and provider DBs and protect the issuer keys separately. Restore to fresh databases, check that provider generation and Core observed generation agree, then restart with the same provider instance and configuration. The Snowflake schema requires fresh Core and fixture databases when starting from an earlier development build.
