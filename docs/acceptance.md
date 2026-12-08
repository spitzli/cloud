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

`just test-kubernetes` uses Minikube v1.38.1 with Kubernetes v1.35.1 and a
local registry. Two synthetic projects deploy through separate API and
provisioning worker processes with a restricted provider service account.
A synthetic quota holds the first app's Pods during independent worker
and provider restarts. The API accepts a second project's deployment while
the worker is down. The replacement worker completes that deployment.
After the quota is removed, the first Deployment reaches readiness and an
idempotent retry keeps the original receipt and Deployment UID.
The test verifies two Pod log sources over REST, live WebSocket output
and app-grant revocation. The HTTP fixture reaches the same ClusterIP Service
before and after an image and container-port update. An update without HTTP
settings preserves the endpoint. A wrong readiness path keeps the app unready,
fails the operation at the Deployment deadline, and allows deletion afterward.
Deletion removes the Service and Pods and retains the Deployment UID as a
generation fence. Hosted RKE2 and network isolation have separate acceptance
checks.

The same test builds two explicit Git commits with BuildKit. The registry
confirms both OCI digests, and HTTP proves that Spitzli rolled out the requested
commit rather than the checked-out or uncommitted content. An intentionally
broken commit returns no image receipt and leaves the running generation,
image and HTTP response intact. The test also rejects a mutable Git reference
and checks that local Git attributes outside the commit do not alter the
build context.

The Minikube sandbox also submits a durable BuildKit job through Core before
starting the separate builder worker. The worker claims it with the restricted
builder login. A failed build leaves the running app unchanged. A successful
job queues one deployment operation, and its committed image serves the
expected HTTP response. Replaying a successful build request returns the
same operation. The PostgreSQL sandbox checks concurrent claiming, lease
expiry and exhaustion, generation conflicts, revoked permission, builder
grants, and tenant-scoped build reads.

The queued jobs use an authenticated synthetic Git repository over HTTPS.
The test rejects a wrong token, reads a replacement token at the same path,
rejects an unrelated CA, and confirms that a redirect target receives no
requests. A successful fetch and build deploys the selected commit through
the same build queue. A local process test checks fetch cancellation stops
the helper process.

The Minikube webhook test rejects invalid signatures and mismatched repository
IDs, ignores other branches, and accepts redelivery after a busy app clears.
The worker rejects an outdated branch tip. A signed push of the current tip
queues one deployment across repeated deliveries and changes the app's HTTP
response. Separate build-log tests exercise runtime-grant denial, sibling and
cross-project denial, access auditing and revocation. PostgreSQL coverage
checks that stale attempts cannot attach output, and a capture test verifies
the bounded tail and control-character handling.

The same flow runs with a signed GitLab fixture on a self-managed HTTPS
origin. The test verifies the timestamp window, signature rotation list,
instance and repository path, and replay with a new signed timestamp. A valid
delivery uses the shared build queue and rolls out the GitLab commit in
Minikube. The migration test seeds a GitHub build under schema 0014,
preserves its delivery ID, fingerprint and idempotency key under schema 0015,
and claims the pending build with the restricted builder login.

A PostgreSQL and local GitHub API fixture exercises the report worker with
a signed App JWT and repository-scoped installation token. It checks the
exact commit, deployment readiness and the configured Details and app URLs.
The worker recovers a check creation and a deployment status whose HTTP
responses were lost. The test also covers webhook deduplication, configuration
rebinding, lease fencing and the reporter login's access restrictions.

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

With the optional standalone branded login build enabled, the browser suite
also verifies the consent screen against ZITADEL 4.21.0. Two login processes
share a Dragonfly decision store. Simultaneous allow and deny submissions
reach different replicas and produce one callback. The browser test checks
read-only token issuance, refusal, replay, origin and proof validation,
and `prompt=none` with and without a login session.

The scoped consent test creates two approvals for one user and client, then
exchanges their authorization codes in reverse order. Each token reads only
its selected project. One further approval reads two explicitly selected
projects. A token obtained by redeeming its code directly at Zitadel is
rejected by Core. Revoking the first grant through the account API blocks
its next MCP call while the other grant remains usable.
The browser suite checks stored project names and icons in the picker,
confirming that project identifiers are hidden from the visible labels.
The approval button stays disabled until a project is selected. The
mobile capture checks the layout at 390 CSS pixels.

The same sandbox registers a separate account project and authorization-code
client. Core checks the JWT's signed `client_id` and confirms the subject and
verified email at UserInfo. The access token creates and lists the personal
workspace. The real ID token and a machine user's token with the account
audience are both rejected. `just test-api` additionally checks four
concurrent first logins, request-to-audit correlation, separate account and
product credentials, and list access after a project grant is revoked. It
denies access through a team bound to a project in another workspace.

App listing uses the same read authorization as fetching an app.
`just test-api` exercises the cursor through REST, the gRPC SDK, the
browser WebSocket SDK and MCP. The PostgreSQL test covers an empty
project, the first and last pages, a deleted app between two live apps
and a revoked project grant between page requests.

The workspace membership test runs two Core replicas against the same
PostgreSQL database. Concurrent redemption produces one membership.
Expired and wrong-email tokens are refused. A viewer can read the
workspace but cannot create apps or invite members. Removing that viewer
ends a gRPC operation watch on the other replica before the test's later
event appears. Their own project remains available, an earlier invitation
cannot restore access, and a fresh viewer invitation does not restore an
old deployer grant. A separate PostgreSQL test checks that a buffered
workload log is blocked even with an independent log grant.

The same suite exercises predefined and custom workspace roles, rejects
foreign workspace role IDs and attempts to add IAM management permissions,
and verifies that a stale invitation cannot grant a revised role. A
custom update-only role can submit an app update and cannot read or
delete apps. Removing read permission closes an open operation stream on
the second replica. Disabling the role removes its permissions while
preserving a separately assigned project grant.

The ownership test promotes multiple workspace owners and verifies
their management rights. It demotes and removes the workspace founder,
checks that the original project and app keep their identities, and races
mutual removal requests on two API replicas. One owner remains and the
last-owner guard rejects a further removal. The upgrade test starts with
the previous schema and verifies that the personal workspace founder's
automatic deployer grant becomes an Owner membership while a separate
project grant is preserved.

### PostgreSQL admission tuning · 8 December 2026

The Release benchmark used PostgreSQL 18.6, a native fixture provider,
128 creates per round, concurrency 24, and three rounds per configuration.
The comparison enabled `pg_stat_statements` and disabled lock-wait logging
for both binaries. Values are medians across the three rounds.

| Same-project workload | Baseline | Statement cache and batched admission |
|---|---:|---:|
| One Core, HTTP accepts/s | 76.4 | 88.6 |
| One Core, completed operations/s | 37.9 | 41.0 |
| One Core, HTTP acceptance p95 | 365 ms | 333 ms |
| Two Core processes, HTTP accepts/s | 51.6 | 67.8 |
| Two Core processes, completed operations/s | 40.8 | 42.2 |
| Two Core processes, HTTP acceptance p95 | 567 ms | 456 ms |

With one Core, the original project-lock statements accumulated 12.27 s
across concurrent calls per round. Maylily clock statements accumulated
0.25 s. These totals include waits across concurrent statements. The
selected change reuses fixed prepared SQL, reserves adjacent IDs in a
single clock update and groups receipt writes inside the same transaction.
Clock updates fell from 640 to 384 per 128 creates including their worker
events. Quota, admission lock order and lease fencing remain in place.

### Standalone provisioning worker · 8 December 2026

`just bench-workers` ran one Release API process and one standalone
provisioning worker with 1, 2 and 4 lanes on disposable PostgreSQL 18.6.
Each of the three rounds per setting issued 128 creates over eight projects
with request concurrency 24. Results are medians across the rounds.

| Metric | 1 lane | 2 lanes | 4 lanes |
|---|---:|---:|---:|
| HTTP accepts/s | 148.7 | 125.2 | 107.2 |
| Completed operations/s | 42.9 | 41.5 | 46.2 |
| HTTP acceptance p95 | 229 ms | 271 ms | 362 ms |
| Queue p95 | 2,072 ms | 1,848 ms | 1,503 ms |
| Highest per-project queue p95 | 2,122 ms | 1,903 ms | 1,570 ms |
| PostgreSQL lock waits logged above 5 ms | 559 | 823 | 1,268 |
| Core database deadlocks observed | 0 | 0 | 0 |

About 90% of the acquired-lock log entries were for the shared Maylily
clock update. The clock accounted for about 65% of logged wait time.
Counts include multiple lock waits inside one statement. The load uses
the native fixture provider and measures Core queue processing with a
local database.

The API accepted and replayed the same IDs after the worker was killed.
Eight reservations and provider allocations survived the restart, including
work recovered after the lease expired. On SIGTERM, the worker completed a
blocked in-flight job after the provider became available and left a
pending job for its replacement. Raw results are in
`target/postgres-workers.json`.

The experiment that released the project lock during ordinary worker
completion shortened operation-tail latency but increased HTTP acceptance
p95 under contention. With the selected variant, one-Core completion p95
was essentially unchanged at 1.59 s. Two-Core completion p95 rose from
675 to 1,055 ms while acceptance outpaced the worker. Use a multi-tenant,
sustained workload to qualify greater worker capacity. These fixture runs
do not establish live provider capacity.

### Fixed-rate provisioning load · 8 December 2026

`just bench-sustained` and `just bench-sustained 2` sent creates to eight
projects at fixed intervals using fresh PostgreSQL 18.6 databases, one
Release API and the native fixture provider. Each cell represents one
24-second run per rate and lane count. Completion rate covers the
traffic window. The harness then waits for all accepted work to finish.
Queue timing comes from outbox event timestamps and the worker records
provider duration after the claim commits.

| Offered requests/s | Lanes | Completions/s during traffic | Waiting at 24 s | HTTP p95 | Queue p95 | Provider p95 |
|---:|---:|---:|---:|---:|---:|---:|
| 20 | 1 | 20.0 | 0 | 14 ms | 46 ms | 10 ms |
| 20 | 2 | 20.0 | 0 | 15 ms | 46 ms | 10 ms |
| 45 | 1 | 40.8 | 101 | 26 ms | 2,248 ms | 10 ms |
| 45 | 2 | 45.0 | 1 | 30 ms | 452 ms | 14 ms |
| 65 | 1 | 36.3 | 688 | 22 ms | 12,607 ms | 10 ms |
| 65 | 2 | 38.5 | 634 | 42 ms | 10,432 ms | 14 ms |

At 65 requests/s, the Maylily clock accounted for 7.2 s of 8.2 s of
logged lock waits with one lane and 36.7 s of 40.2 s with two. These are
aggregated waits above 5 ms across concurrent statements. All 6,240
requests completed after draining with one fixture allocation each and
zero recorded Core database deadlocks. Raw results are in
`target/postgres-sustained.json` and `target/postgres-sustained-2.json`.

## Core rollout, recovery and replica admission

`just test-rollout path/to/previous/server` uses disposable PostgreSQL and
provider fixtures. It holds an accepted HTTP request at its project lock
while sending SIGTERM, checks gRPC watch termination and WebSocket close
code 1012, and cross-checks the durable receipt on the other replica.
One of two concurrent socket upgrades may redeem a ticket. Expired and
replayed tickets are denied. Linked identities share the principal's budget,
and filling one project's stream budget leaves another project usable.

The test holds a local fixture build during SIGTERM and confirms one
deployment handoff before the build worker exits. The next queued build
runs once after restart. A separate local GitHub fixture holds an in-flight
check update during drain and verifies its database checkpoint and recovery
after a lost remote acknowledgement. The operator test denies both active leases
and stale generations, distinguishes the operator login from the API login,
records requests for scheduled and already-due operations, and observes the
previously allocated provider resource.

For schema 23 to 25, the previous binary accepted an operation, the updated
binary replayed it after migration, and the previous binary refused startup
on the new ledger. After a restore to a fresh database it replayed the same
receipt. Run `just test-rollout` without a binary to exercise the other checks.

## Remaining release gates

The fixture models one provider instance with a single capability. Existing operations retain their pinned instance during drain. General placement, manual reconciliation actions and declarative provider runtime installation remain open.

Further first-handoff evidence remains for exhaustive slow-consumer and malformed-input matrices, per-operation tracing and production profiling. Compatibility against a previously published contract begins with the first published baseline. Metrics, detailed recovery tooling and administrative grant automation are still limited. The checked-in workflow requires an available EU self-hosted runner.

## Local backend and browser test console

`just demo-ui` starts a loopback-only browser console with disposable Core,
issuer, DNS and build fixtures. Switch between Lea and Tim to test tenant
isolation. Create an app, queue a fixture build, reserve a managed name,
publish and verify a local `.test` TXT proof, manage a workload binding and
its project grant, inspect file-area registrations and read queue metrics.
The response panel shows the actual Core response for each action.
`just test-demo-ui` exercises those flows in Chromium and checks that the
page fits a mobile viewport.

The database suite in `just test-api` covers domain contention and expiry,
file-area RLS and denied-read auditing, queue metrics after expired leases,
the scoped workload token exchange with signed fixtures and the separate
`apps.deploy` permission. A DNS-verified domain remains `routing_pending`
until the edge and TLS path is qualified. A registered file area exposes
metadata while transfer qualification proceeds independently. The demo uses
a fixture build executable. A real GitHub Actions exchange and public build,
domain and storage traffic have staging gates.

## Installation settings and plugin configuration

`just test-config` uses disposable PostgreSQL, the private operator API
and an approved example extension. It checks YAML import and automatic
file changes, idempotent imports, conflicting API edits, stale revisions,
worker settings and storage placement. A workspace override selects its
own destination. API retargeting of an in-use backend is denied, while a
change to a default affects new areas. The example verifies schema-derived
settings and UI metadata, rejects unknown fields, and reads the configured
status label from the running extension provider.

The operator panel's plugin page renders the approved configuration schema
and saves through the private API with CSRF, origin and `If-Match` checks.
Stale, forged and oversized submissions fail, and the audit records the
staff identity. The customer Console lists and calls the project tool only
for a granted caller. Another workspace, an ungranted user and a revoked
grant see no tool and get 404 for its page and call. Core denies the direct
REST call with 403. Chromium covers these entry points with real cookies and
`Origin` headers: Staff sign-in, a settings submit, a stale second tab, a
denied non-staff account, a tool call that returns the new setting and
cross-workspace denial. The private extension fixture checks that listings
match an unknown project before a grant, after a provider is disabled and
after a revoke. `just test-plugin DIR PROVIDER` validates, installs, grants,
configures and calls a plugin from a separate checkout, such as
`spitzli/cloud-plugin-template` or a plugin created with its `cloud-plugin new`.

The same test exercises Staff sign-in and both wizard forms against the
private API. It checks audience isolation, live UserInfo, CSRF, stale saves,
preserved workspace overrides and audited staff attribution. The Console
registration callback rejects unverified identities and identities from
another home organization. `just test-zitadel` verifies the actual Zitadel
home-organization claim and repeated registration with the same workspace
and project. The hosted sign-up form and verification email delivery are
staging checks.

The Staff/customer checks cover the same subject signing in with a separate
customer credential, one personal workspace, denial of self-registration
from `Admin`, and app access to another workspace only after an invitation.
Zitadel checks exercise both home organizations with the same customer
client.

## Kubernetes domain routing

`just test-domain-routing` runs the known-image path on the dedicated
Minikube profile. A disposable Traefik instance serves two project
namespaces through its private loopback forwards. The test publishes a
local TXT proof, validates TLS with a test certificate and checks the
backend through the Traefik router state. It writes the activation receipt
only after these checks. It restarts the domain worker, withdraws one
Ingress and confirms that the hostname remains reserved until the observer
acknowledges removal. The other project then takes the hostname. A delayed
publish for the first assignment is rejected at the provider.

`stale_attempts_cannot_release_domains_and_paused_routes_stay_reserved`
in `just test-api` verifies the PostgreSQL lease fence, retention during app
deletion, cross-project name conflict before retirement and reservation
after a protective pause. A private RKE2 edge, per-replica observations and
eligible TLS and DNS are staging requirements.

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

## Managed customer files

Run `bash tools/test-file-storage.sh` for the opt-in Core adapter. Its
disposable OpenSSH and MinIO fixtures exercise direct SFTP and S3. Before
customer access, repeat the relevant tests with isolated areas on the intended
providers. Verify the signed-URL constraints in the Console browser, durable
quota and audit across Core restarts, and worker cleanup of late and versioned
writes. The [file storage contract](file-storage-prototype.md) lists the
remaining cutover checks.
