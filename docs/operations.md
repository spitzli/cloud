# Configure and operate the headless sandbox

Core and fixture use separate databases and need PostgreSQL 15 or newer. Use local TCP or Unix sockets. Protect credentials with OS-level access controls. The Core uses separate pools of up to eight connections for API requests and worker jobs. Enable a TLS reverse proxy for remote use. The proxy must forward HTTP/2 gRPC trailers, the MCP Host and WebSocket upgrade headers. Keep the two Core listeners on loopback. A same-origin proxy can serve a Console and forward only the configured API routes.

| Setting | Meaning |
|---|---|
| `CLOUD_DSN` | Local PostgreSQL connection string for the API login. Required when serving, including MCP stdio. Secret. |
| `CLOUD_WORKER_DSN` | Local PostgreSQL connection string for the worker login on the same Core database. Required when a provider is configured. Secret. |
| `CLOUD_ADMIN_DSN` | Local connection string for the database owner. Required by `migrate`, `bootstrap` and `link-identity`. Secret. |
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

The verifier uses the configured issuer's own discovery and JWKS endpoint, RS256, expiry and audience. Configure Zitadel to issue JWT access tokens and add the project audience to the authorization request. MCP discovery at `/.well-known/oauth-protected-resource/mcp` supplies the exact resource and issuer. Authorization must yield a JWT for the MCP audience with the approved action names in the space-separated `scope` claim. The Core rejects tokens carrying both configured Cloud audiences. MCP discovery and each call require both the token scope and a current Cedar grant on the project. Use `server mcp-stdio` with the MCP credential for local clients.

For interactive testing, `just test-zitadel` registers a public native
client with S256 PKCE and a loopback redirect. It exercises a disposable
Login V2 consent page backed by a separate `IAM_LOGIN_CLIENT` credential.
The page binds the decision to Zitadel's authorization request, registered
client, redirect URI and authenticated browser session. The fixture maps
Zitadel's requested project role scopes to `apps.read` and
`example.projectstatus.v1.status.read` for the registered test client. Refusal
returns `access_denied`. A separate RMCP process connects through the local
TLS proxy and checks discovery, the provider read, scope restriction and
revocation. The sandbox provisions all credentials and disposes of its
containers after the test. Qualify the deployed login profile with the
intended customer MCP client before enabling customer access.
[Zitadel custom login](https://zitadel.com/docs/guides/integrate/login-ui/oidc-standard) · [Zitadel scopes](https://zitadel.com/docs/apis/openidoauth/scopes)

## Switch the identity issuer

Use the local operator command with `CLOUD_ADMIN_DSN` to bind an
explicit issuer and subject pair to an existing principal.

```sh
server link-identity SOURCE_ISSUER SOURCE_SUBJECT TARGET_ISSUER TARGET_SUBJECT
```

Verify the two subjects with their respective identity administrators. The
command records the source, target, principal, time and authenticated
PostgreSQL role in `identity_link_audit`. Repeating the link returns the same
principal. A target already bound to another principal is rejected.

After linking the account, configure `CLOUD_ISSUER` and the API and MCP
audiences for the target issuer and restart the Core. Each Core process
verifies tokens from one issuer. Existing project grants, resources and audit
records retain the same principal.

## Core database roles and migrations

Create the two group roles and their distinct logins once per PostgreSQL
cluster before migrating a fresh or existing Core database. For example,
run the following as a role administrator in `psql` and set both passwords
at the prompts. Use a dedicated schema owner for `CLOUD_ADMIN_DSN`. If a
cluster serves multiple Core installations, restrict each database's
`CONNECT` grant to that installation's logins and owner.

```sql
CREATE ROLE spitzli_api NOLOGIN;
CREATE ROLE spitzli_worker NOLOGIN;
CREATE ROLE cloud_api_login LOGIN IN ROLE spitzli_api;
CREATE ROLE cloud_worker_login LOGIN IN ROLE spitzli_worker;
\password cloud_api_login
\password cloud_worker_login
```

Stop Core processes before upgrading an existing deployment. Run
`server migrate` with `CLOUD_ADMIN_DSN` before serving. Then start the API and
worker with their respective restricted logins. Reserve the owner credential
for operator commands. The server embeds the numbered migrations in
`apps/server/migrations`.

The API binds the verified identity and project to each SQL transaction.
Row-Level Security filters project data at the database and Cedar checks
the actor's live grants on every call. The API login can set transaction
context and must be kept server-side. The worker has cross-project access
to the queue, resource status, reservations and events through its own role.

The runner takes a PostgreSQL advisory lock and applies pending migrations
in a single transaction. `cloud_schema` records each version, name, SHA-256
checksum and application time. A gap, an unknown version or a changed
checksum stops startup. The runtime verifies the ledger with read-only
access. The earlier Snowflake ledger at versions 3 or 4
is upgraded in place. Its application times remain unknown.

Add a new numbered SQL file and register it in
`apps/server/src/storage/postgres/migrations.rs`. Keep applied SQL immutable and use a
new forward migration for corrections. Write migrations that can run inside
a transaction. Keep a database backup for schema changes that require a
restore.

## Project status extension sandbox

`just test-extension` runs `GetStatus` against separately started loopback
gRPC provider instances through REST, public gRPC, WebSocket and MCP. The
fixture returns synthetic status and uses migrations 7 through 10. Stop older
Core instances before migrating so they release connections to the old provider
schema. `just test-extension-sdk` also installs the generated SDK and shared
client from their separate local archives and calls the fixture from Node and
Chromium. `just bundle-extension` writes the versioned extension archive and
reference to `target/`.

For a local Core configured with an issuer, the extension paths below are
relative to `cloud.yml` unless absolute. The provider and Core share the private
fixture credential through their respective configuration.

```yaml
extension:
  manifest: examples/m5-project-status/manifest.yml
  descriptors: target/m5-project-status.bin
  providers:
    - instance: default
      endpoint: http://127.0.0.1:50071
      token_file: /run/secrets/project-status-primary-token
    - instance: standby
      endpoint: http://127.0.0.1:50072
      token_file: /run/secrets/project-status-standby-token
```

Run the operator commands with `CLOUD_ADMIN_DSN` and the configured
`CLOUD_ISSUER`. `install` pins the manifest and registers the first configured
provider. The legacy `provider_endpoint` and `provider_token_file` configuration
maps to instance `default`. Core chooses the first configured instance with an
approved, active endpoint. Provider state and project grants are live.

A direct project grant authorizes only this extension action and remains in
effect until revoked. Revoke extension grants alongside project role changes
when offboarding a principal. Use attributable database logins for operator
actions that require individual attribution in the audit trail.

```sh
server --config cloud.yml extension install
server --config cloud.yml extension enable-provider default
server --config cloud.yml extension add-provider standby
server --config cloud.yml extension enable-provider standby
server --config cloud.yml extension grant PROJECT SUBJECT
server --config cloud.yml extension drain-provider default
server --config cloud.yml extension remove-provider default
server --config cloud.yml extension revoke PROJECT SUBJECT
server --config cloud.yml extension disable-provider standby
```

Draining stops new reads from selecting that instance. Reads admitted before
the change can finish. Remove an instance once it is draining or disabled.
An extension upgrade approves a newer manifest with the same Protobuf
descriptor, bindings, permission and visibility. Point the new Core profile
at the new manifest and run `server --config next.yml extension upgrade
OLD_MANIFEST OLD_DESCRIPTOR`. The old profile stays eligible until
`retire-version` is run from its config. For rollback, run `restore-version`
from a previously approved profile's config. The audit trail records provider
instances and revision digests. The registry retains one approved revision.

The REST call is `GET /v1/projects/{project_id}/extensions/example.projectstatus.v1/status`.
The public gRPC method is `/example.projectstatus.v1.ProjectStatus/GetStatus`.
WebSocket uses `example.projectstatus.v1.status` with `{"project":{"value":"PROJECT_ID"}}`.
MCP uses `example_projectstatus_v1_status` with the same input and displays the
tool only for a caller with the extension scope, a current project grant and an
approved provider. Configure the `example.projectstatus.v1.status.read` scope
for approved MCP clients at the issuer. The public discovery document advertises
the built-in scopes.

An approved manifest with `private: true` gives callers without a current
grant the normal unknown-route or unknown-tool response on a direct guess.
Authorized callers receive the standard typed result and failure envelopes.

Core returns its log correlation ID in `X-Request-ID` on REST and in gRPC
metadata, in `requestId` on WebSocket and in `_meta.requestId` on MCP tool
replies. This profile supports one read-only unary extension with a project
input and a loopback provider endpoint. The public gRPC binding takes one
uncompressed Protobuf message up to 16 KiB.

## Dragonfly key cache

Start the Core with `server --config cloud.yml`. The repository includes
`cloud.example.yml`. Configure the cache in that YAML file.

```yaml
cache:
  backend: dragonfly
  url: redis://127.0.0.1:6379/0
  password_file: /run/secrets/dragonfly-password
```

Use `redis://` on an explicit loopback IP or `rediss://` with a trusted TLS
certificate for a remote instance. Put the password in the referenced file.
Relative password paths are resolved from the YAML file's directory.
`backend: memory` and an omitted cache section select the in-memory adapter.

The adapter shares only OIDC public key sets under the
`spitzli:oidc:jwks:v1:` namespace. Restrict write access to this namespace to
the Core verifier. Entries expire after at most 30 seconds, and authentication
fetches keys directly from the configured issuer if Dragonfly is unavailable.
Run `just test-dragonfly` for the shared-cache, expiry and outage checks.

## Isolated Docker provider

Run `just test-docker` to validate the lifecycle against a disposable Docker
daemon and local image registry. The test starts Docker-in-Docker with
privileged daemon setup and runs the app containers with container networking
disabled. It requires local Docker access, `psql`, Bun and the Rust toolchain.

The provider source lives in `providers/docker`. For a persistent instance, build `docker-provider` with
`cargo build --locked -p docker-provider` and give it a dedicated Docker Unix
socket and a separate local PostgreSQL database. The provider persists desired
generations in PostgreSQL and identifies its containers by name and labels. Keep
the instance, daemon and database together on restart or restore.

| Provider setting | Meaning |
|---|---|
| `DOCKER_PROVIDER_DSN` | Connection string for the provider journal. Secret. |
| `DOCKER_PROVIDER_SOCKET` | Absolute path to the dedicated Docker Unix socket. |
| `DOCKER_PROVIDER_INSTANCE` | Stable instance name. Use the same value in the Core's `CLOUD_PROVIDER_INSTANCE`. |
| `DOCKER_IMAGE_REPOSITORY` | One approved image repository. The app supplies an OCI digest from this repository. |
| `PROVIDER_LISTEN` and `PROVIDER_TOKEN` | Loopback gRPC address and shared Core/provider credential. |

Point `CLOUD_PROVIDER_ENDPOINT` at that gRPC listener and set
`CLOUD_PROVIDER_MAX_REPLICAS=1`. The current provider runs one container per
app and checks Docker's running state and any image health check. Docker uses
the `unless-stopped` restart policy for app containers. An image update
replaces the container and can interrupt availability. App ports stay private.

The provider stages up to two image pulls per process, sharing an in-flight
pull between jobs that name the same digest. Downloading an image leaves the
PostgreSQL job row available for updates and deletes. Container mutations take
the app row lock and recheck the operation and generation before applying work.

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

## PostgreSQL load baseline

`just bench-postgres` runs the same concurrent create workload with one and
two Core processes on one disposable PostgreSQL server. The native fixture
provider has a fresh database for each round. The report at
`target/postgres-load.json` includes HTTP latency, queue and worker latency
from outbox event timestamps, throughput and lock waits logged by PostgreSQL
above the 5 ms threshold. The separate restart scenario kills a worker
holding a lease and checks that retries preserve the operation IDs,
reservations and provider allocations.

Stop the Core and its worker before a coordinated backup or restore. Snapshot both Core and provider DBs and protect the issuer keys separately. When restoring to another PostgreSQL cluster, provision the role names and database owner before restoring the schema and grants. Restore to fresh databases, check that provider generation and Core observed generation agree, then restart with the same provider instance and configuration. The Snowflake schema requires fresh Core and fixture databases when starting from an earlier development build.
