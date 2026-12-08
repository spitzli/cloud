# Configure and operate the headless sandbox

Core and fixture use separate databases and need PostgreSQL 15 or newer. Use local TCP or Unix sockets. Protect credentials with OS-level access controls. The Core uses separate pools of up to eight connections for API requests and worker jobs. Enable a TLS reverse proxy for remote use. The proxy must forward HTTP/2 gRPC trailers, the MCP Host and WebSocket upgrade headers. Keep the two Core listeners on loopback. A same-origin proxy can serve a Console and forward only the configured API routes.

| Setting | Meaning |
|---|---|
| `CLOUD_DSN` | Local PostgreSQL connection string for the API login. Required when serving, including MCP stdio. Secret. |
| `CLOUD_WORKER_DSN` | Local PostgreSQL connection string for the provisioning worker login on the same Core database. Required by `server worker` and by combined mode with a configured provider. Secret. |
| `CLOUD_BUILDER_DSN` | Local PostgreSQL connection string for the build queue login. Required by `server build-worker`. Secret. |
| `CLOUD_REPORTER_DSN` | Local PostgreSQL connection string for the GitHub report worker login. Secret. |
| `CLOUD_ADMIN_DSN` | Local connection string for the database owner. Required by operator commands such as `migrate`, `bootstrap` and `link-identity`. Secret. |
| `CLOUD_OPERATOR_DSN` | Local connection string for a named operator login used by `reconcile-operation`. Secret. |
| `CLOUD_METRICS_DSN` | Local connection string for the read-only queue snapshot login. Secret. |
| `CLOUD_CONFIG_DSN` | Local connection string for the dedicated installation configuration operator login. Secret. |
| `CLOUD_CONFIG_LISTEN` | Loopback address for the separate configuration API, default `127.0.0.1:8090`. |
| `CLOUD_CONFIG_TOKEN_FILE` | Private file owned by the service user containing the configuration API bearer credential. Secret. |
| `CLOUD_CONFIG_STORAGE_HOSTS` | Comma-separated bootstrap allowlist of exact managed storage endpoint hosts. |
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

### Account onboarding

The optional REST account profile uses a dedicated OAuth resource and a
registered human login client. Configure it only on an issuer where that
client uses the authorization-code flow with S256 PKCE. For Zitadel,
register the client in a separate account project, enable JWT access tokens
and request `openid email` and the account project audience. Restrict
project access to the intended product users. Use the same signed issuer
and subject when a separate API credential accesses the resulting project.

```yaml
accounts:
  audience: "ACCOUNT_RESOURCE_ID"
  client_id: "REGISTERED_ACCOUNT_CLIENT_ID"
  userinfo_url: https://auth.spitzli.cloud/oidc/v1/userinfo
  required_userinfo_claim:
    name: urn:zitadel:iam:user:resourceowner:id
    value: "CLOUD_ORG_ID"
  self_service_registration: true
```

Core verifies the issuer, audience and signed authorized party, and queries
the issuer-local UserInfo endpoint for the same subject and a verified
email. The email check is an admission signal. Identity links use only
issuer and subject. API and MCP audiences stay separate from the account
audience. Service principals created with `server bootstrap` retain their
existing grants and are ineligible for personal workspace provisioning.
When self-service registration is enabled, Core requires the configured
UserInfo claim. Use the immutable ID of the `Cloud` home organization and
request `urn:zitadel:iam:user:resourceowner` alongside `openid email`. Enable
registration with email verification in `Cloud` and keep self-registration
disabled in `Admin`. Use the separate account client and exact callback
documented in the [Console README](../apps/console/README.md).

After hosted registration, Console calls `POST /v1/account/register` with the
account bearer. The route is available only with
`self_service_registration: true`. Existing verified users can onboard after
sign-in through `POST /v1/account/personal-workspace`. Both return
decimal-string `workspace` and `project` IDs. The first call creates
the user principal, personal workspace and default project with an initial
quota of one app. The creation audit and response carry the request ID.
Concurrent calls return the same workspace and project. The two read
endpoints use live grants and accept `?after=<nextCursor>` for pages of 50.

- `GET /v1/account/workspaces`
- `GET /v1/account/workspaces/{workspace}/projects`

- Staff in `Admin` can sign in to the customer Console with the same account
  when the API YAML also contains the [Staff profile](#installation-configuration).
  Configure the same issuer, the same home organization claim name with the
  distinct `Admin` ID, separate clients and the approved Staff subject list.
  The Console pins the organization only during registration. Use the
  full Zitadel login name if names overlap between organizations.
- Give `Admin` access to the Zitadel projects that own the customer account
  and API applications when project access checks are enabled. If either
  project requires a role assignment, assign the ordinary product user role
  to the Staff users. The owning organization already has project access.
  [Zitadel projects and grants](https://zitadel.com/docs/guides/manage/console/projects-overview)
- Core gives Staff their own personal workspace on first customer sign-in.
  Invite Staff to another workspace using their verified account email.
  Removing a Staff subject from the deployed profile removes admission via
  the `Admin` organization. Workspace memberships and issued product
  credentials have their own revocation rules.

Project list entries include the stored display name and icon. Use
`server set-project-display PROJECT NAME ICON` with the admin connection
to name an existing project. Available icons are `grid`, `cube`, `globe`,
`rocket`, `database` and `lab`. Older projects without a stored name use
a localized fallback in consent. Personal default projects have their own
fallback label.

### Workspace invitations and membership

Workspace owners manage invitations and members with the
account credential. Invitees sign in with their existing verified account
and complete account onboarding before redeeming an invitation.

| Route | Request or result |
|---|---|
| `POST /v1/account/workspaces/{workspace}/invitations` | Send `email` and `role`. Returns the invitation token once and an expiry time. |
| `POST /v1/account/workspace-invitations/accept` | Send the invitation `token` in the body. Returns the workspace, principal and role. |
| `GET /v1/account/workspaces/{workspace}/members` | List active members. Use the returned `nextCursor` as `after`. |
| `DELETE /v1/account/workspaces/{workspace}/members/{principal}` | Remove a member. Repeat requests are safe. |

Invitations expire after 24 hours. Redemption checks the verified UserInfo
email, preserving the local part and comparing the domain case-insensitively.
Tokens are stored as hashes. An expired, used or mismatched invitation
returns the same response. The pilot returns the token to the owner for
delivery through the client.

Workspace roles `viewer` and `deployer` apply to projects in the workspace.
Log and extension permissions still have separate grants. Removing a
member revokes their workspace access and removes their direct, team, log
and extension grants there. Existing MCP grants lose the affected project
permissions. Pending invitations issued before removal cannot restore
access. A fresh invitation assigns the new role. Revocation reaches other
replicas through live database authorization, including checks before
publishing buffered stream records. Accepted jobs retain their existing durable
worker lifecycle.

### Workspace roles

Workspace owners can manage roles with the account credential. The
predefined roles are shared by all workspaces.

| Title | Role key | Permissions |
|---|---|---|
| Reader | `viewer` | `apps.read` |
| Writer | `operator` | `apps.read`, `apps.update`, `apps.deploy` |
| Admin | `deployer` | `apps.read`, `apps.create`, `apps.update`, `apps.delete`, `apps.deploy` |
| Owner | `owner` | Admin app permissions and workspace membership, invitation and role management |

Use the role catalog to select from the supported app permissions when
creating a custom role. Custom roles belong to one workspace. Include
`apps.read` when members need to read apps or follow operation progress.
Workspace administration is an ownership capability. Log and
extension access still use their independent grants.

An owner assigns `owner` to an existing active member through the member
role endpoint. Invitations offer the other roles. Co-owners share the
same authority. The API returns a conflict if a role change or removal
would leave the workspace without an owner. Projects belong to the
workspace and keep their IDs through ownership changes. Removing the
person who originally received the workspace as their default detaches
that personal preference. Their next onboarding call can create a new
personal workspace. A demotion keeps the preference while the member
remains active.

| Route | Request or result |
|---|---|
| `GET /v1/account/workspaces/{workspace}/roles` | List predefined roles, supported permissions and the workspace's custom roles. Use `after` with `nextCursor`. |
| `POST /v1/account/workspaces/{workspace}/roles` | Create a custom role with `name` and `permissions`. Returns the role ID and revision. |
| `PUT /v1/account/workspaces/{workspace}/roles/{role}` | Replace `name` and `permissions` using `expectedRevision`. |
| `DELETE /v1/account/workspaces/{workspace}/roles/{role}?expectedRevision={revision}` | Disable a custom role and retain its audit history. |
| `PUT /v1/account/workspaces/{workspace}/members/{principal}/role` | Assign `role` to an active member, including `owner`. Include `roleRevision` when assigning a custom role ID. |

Invitations accept either a predefined role key or a custom role ID.
Pin custom roles with `roleRevision`. Updating or disabling that revision
invalidates outstanding invitations that reference it. Changes to assigned
roles take effect on live authorization checks, including operation
streams. Disabling a role removes that role's permissions and keeps the
member available for reassignment. Independent scoped grants are separate
from role changes. Workspace membership removal still revokes those grants
within that workspace.

### Workload identities

The account API at `/v1/account/workspaces/{workspace}/workload-identity`
lets Workspace Owners manage service accounts, GitHub Actions trust providers
and exact subject bindings. Each trust provider has its own exchange audience.
Bind the immutable GitHub repository owner ID and repository ID alongside the
exact `sub` claim. A binding can receive the dedicated `apps.read` grant for
one project in the same workspace through `PUT /bindings/{id}/project`.
Deleting the grant revokes it. Create a new binding to target a different
project or to replace a revoked grant.

Enable the optional token exchange with `workload_exchange: true` in the
API YAML and an account identity profile. Submit the workspace, provider,
binding and signed GitHub assertion to `POST /v1/workload-identity/token`.
Use the returned bearer credential for
`GET /v1/workload-identity/projects/{project}/apps`. It lasts at most two
minutes, is scoped to the granted project and is checked against the live
binding and grant. Normal product, account and MCP routes keep their
existing credential profiles. Qualify an end-to-end staging exchange with
the intended GitHub workflow before enabling real workloads.
Keep the exchange disabled during database restore. Revoke restored
credentials and wait out the assertion replay window before reopening it.

### App domains

Enable the domain API in server YAML with an explicitly trusted DNS resolver.
Use a private resolver you control. The provider queries it directly over
UDP and TCP.

```yaml
app_domains:
  dns_resolver: "127.0.0.1:53"
  allow_site: false
```

List and claim names under `/v1/projects/{project}/apps/{app}/domains`.
Create a managed reservation with `{"kind":"managed","slug":"hello"}`.
Create a custom claim with `{"kind":"custom","hostname":"hello.example.org"}`.
Publish the exact TXT challenge returned by Core and call
`POST /v1/projects/{project}/apps/{app}/domains/{domain}/verify` to verify it.
Unverified claims expire after 30 minutes. Keep the TXT proof in place
while the domain is published. A negative ownership check pauses an
existing route and keeps the hostname reserved. Disabling app HTTP has the
same effect. After correcting the condition, explicitly remove and claim a
paused mapping to obtain a new fenced assignment.

Run the optional `server --config PATH domain-route-worker` with
`CLOUD_WORKER_DSN`, the same provider instance as the app and that provider's
authenticated endpoint. The worker claims verified mappings from PostgreSQL,
rechecks custom TXT proof and waits for the configured provider to confirm
activation or withdrawal.

The Kubernetes driver uses a namespace-local Ingress and the provider-owned
ClusterIP Service. Configure a dedicated class, HTTPS entry point, observer
namespace and TLS Secret names in the provider YAML. Keys in `tls_secrets`
are exact custom hostnames or managed zone names. Infra supplies certificates.
Domains without a configured certificate retry once per minute. A missing
or stale edge observation reports pending even if the last route can still
serve a request.

```yaml
domain_routes:
  ingress_class: traefik-staging
  entrypoint: websecure
  observer_namespace: routing-observer
  tls_secrets:
    routing-smoke.spitzli.test: routing-smoke-tls
```

In the authorized project namespaces grant the routing identity
`get/create/update/delete` on Ingresses and `get/create` on routing fence
ConfigMaps. The app provider uses its existing Namespace marker, Deployment
and Service reads. Grant the routing identity only `get` in the observer
ConfigMap namespace. Admission rules should restrict route class, backend
and fence names. Keep the observer identity and namespace outside tenant
control. [Traefik Kubernetes Ingress](https://doc.traefik.io/traefik/reference/install-configuration/providers/kubernetes/kubernetes-ingress/)

The observer writes a ConfigMap named `spitzli-route-<assignment>` in
`observer_namespace` after independently confirming the exact route against
every serving edge replica. Use the data keys `state`, `assignment`,
`hostname`, `namespace` and `uid`. For `state: active`, use the Ingress
UID and also supply `resourceVersion` and `observedAt` as Unix seconds.
Refresh evidence at least every minute. The provider accepts it for up to
90 seconds. Verify HTTPS with the actual hostname and the expected
backend. For `state: retired`, use the immutable retirement ConfigMap UID
after a Kubernetes GET returns 404 for the Ingress and all edge replicas
confirm the old router is gone. Retain the fence while the namespace exists.
Core keeps the name reserved until the validated retirement receipt.
[Kubernetes deletion preconditions](https://kubernetes.io/docs/reference/kubernetes-api/definitions/preconditions-v1-meta/)

For a restore, stop route workers and reconcile the actual edge and retained
fences against restored assignments before admitting route changes. When
returning to a pre-routing schema, withdraw any already published routes
through the current worker and verify their removal before restoring.

### Registered file areas

A database owner can register an already allocated backend with
`server --config cloud.yml register-file-area WORKSPACE NAME INSTANCE ROOT CREDENTIAL_REF QUOTA_BYTES`.
Declare named instances in `file_storage.backends`. Each instance selects
the SFTP or S3 adapter and assigns opaque credential references to files in
the operator's secret store. Core derives the backend type from the named
instance and validates the credential reference before registration.
Use absolute scoped paths such as `/areas/team-files` for `ROOT`.
Relative credential file paths resolve from the YAML file's directory.
The [example YAML](../cloud.example.yml) shows both backend kinds.
For a different server or bucket, register a new instance and reconcile
the placement through the storage cutover process.

Use `file_storage.placement` for named purposes such as `customer_files`
and `uploads`. Each policy can select a default backend and overrides
keyed by workspace ID. Register through the purpose with
`server register-file-area-for WORKSPACE NAME PURPOSE ROOT CREDENTIAL_REF QUOTA_BYTES`.
Policy edits apply to new placements. Replaying a registration returns
the original area and placement.

The current Workspace Owner can read summary metadata at
`/v1/account/workspaces/{workspace}/file-areas`. The database retains up to
32 denied reads per principal per minute in the audit table. The prototype's
transfer and cleanup tests remain independent of metadata registration.

### Installation configuration

Supply each PostgreSQL connection string through its process-specific
`CLOUD_*_DSN` environment variable. In Kubernetes, provide those variables
from Secrets. Core connects and checks the schema before it can read managed
installation configuration.

The managed database profile covers `file_storage` and
`worker_concurrency`. Import these keys from the existing server YAML via
`server --config PATH config-import`. For automatic file import, start
`server --config PATH config-serve`. It processes changes to that one local
seed file. YAML fields outside these managed sections stay with their
current deployment configuration.

`GET /v1/operator/config` on the separate operator listener returns the
settings and quoted revision. Use the private operator credential and
send the intended document to `PUT /v1/operator/config` with that revision
in `If-Match`. Stale writes return 412. Changed file fields merge against
the last accepted import. Conflicting file and API edits keep the previous
database revision. Restart provisioning workers to apply a new lane count.
The [configuration inventory](adr/0004-installation-config-and-extension-ui.md#configuration-inventory)
lists remaining deployment-local and managed settings.

Choose one credential mode per `config-serve` listener. In machine mode,
mount `CLOUD_CONFIG_TOKEN_FILE` for direct API access. For the staff wizard,
unset that variable and set the profile below. Run the
[operator panel](../apps/operator/README.md) on its own HTTPS origin and
point it at this private listener. Enforce MFA on the staff issuer.

```yaml
operator_identity:
  issuer: https://auth.spitzli.cloud
  audience: "STAFF_RESOURCE_ID"
  client_id: "STAFF_OPERATOR_CLIENT_ID"
  userinfo_url: https://auth.spitzli.cloud/oidc/v1/userinfo
  subjects: ["STAFF_IMMUTABLE_SUBJECT"]
  required_userinfo_claim:
    name: urn:zitadel:iam:user:resourceowner:id
    value: "ADMIN_ORG_ID"
```

Core checks the client, signed audience, subject allowlist and current
UserInfo on each request. When using the same issuer, include the staff
audience profile in the public API's deployment YAML so the API rejects
tokens that also carry that audience. Audit records store the staff issuer
and subject for installation and plugin changes.
The operator panel serves the installation and plugin API reference under
`/docs`. Both the page and its JSON document recheck Staff access.

Grant the named configuration login only the functions and reads used by
the private service. Configure the storage host allowlist independently
from the API. Managed storage credential paths are opaque single-component
references in a dedicated storage secret store.

```sql
GRANT USAGE ON SCHEMA public TO cloud_config_login;
GRANT SELECT ON public.cloud_schema, public.installation_config TO cloud_config_login;
GRANT EXECUTE ON FUNCTION public.bound_file_destinations(),
    public.save_installation_config(bigint,jsonb,jsonb,text,text,text[]),
    public.read_extension_configuration(text,text,text),
    public.save_extension_configuration(text,text,text,bigint,jsonb,text)
    TO cloud_config_login;
```

### Extension configuration and UI slots

An approved extension manifest can declare a Protobuf message with
`configuration` and declarative `ui` contributions. With the extension's
deployment file supplied to `config-serve`, the operator API exposes the
pinned contract at `GET /v1/operator/plugin/{instance}`. Send that
instance's typed Protobuf JSON to `PUT` on the same route with
`If-Match`. Config edits are scoped to the approved digest. The provider
receives the encoded configuration message in
`spitzli-extension-config-bin` after Core authorizes the invocation.
Keep secret values in provider deployment credentials. The example
project-status extension declares both slots and uses the configured
status label. The future Console can render forms from this metadata.

### List apps in a project

Use `GET /v1/projects/{project}/apps` or `client(transport).apps.list`.
The list contains current apps, including pending and failed apps, in
ascending ID order. Confirmed deletions are omitted. Use `pageSize` from
1 to 20, with a default of 16. If the response includes `nextCursor`,
pass it as `after` on the next request for the same project. Core checks
the current `apps.read` grant and any active MCP delegation on every page.

### Project-scoped MCP delegation

Enable the pilot with the account profile and a fixed MCP client ID.
Configure it on every API and MCP stdio instance before routing traffic.
Use two distinct private bridge secrets. The login deployment uses the
same credentials from file mounts. Keep `/internal/mcp-delegations/*`
on the trusted network.

```yaml
mcp_delegations:
  client_id: "REGISTERED_MCP_CLIENT_ID"
  login_secret_file: /run/secrets/mcp-delegation-login
  token_secret_file: /run/secrets/mcp-delegation-token
```

The pilot lets the client delegate `apps.read` for explicitly selected
projects. It covers app details, operations, events and build status under
the same read action. Core stores the approved permission rows and the
fingerprints of the exact OAuth code and access token. The grant lasts
at most 15 minutes. A valid Zitadel access token from a direct issuer
exchange cannot use MCP without a matching Core grant. On every protected
call Core checks the token scope, active grant, selected project and live
IAM role. The separate account token can list and revoke the user's own
grants through `GET /v1/account/mcp-delegations` and
`DELETE /v1/account/mcp-delegations/{id}`.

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

Create the group roles and their distinct logins once per PostgreSQL
cluster before migrating a fresh or existing Core database. For example,
run the following as a role administrator in `psql` and set both passwords
at the prompts. Use a dedicated schema owner for `CLOUD_ADMIN_DSN`. If a
cluster serves multiple Core installations, restrict each database's
`CONNECT` grant to that installation's logins and owner.

```sql
CREATE ROLE spitzli_api NOLOGIN;
CREATE ROLE spitzli_worker NOLOGIN;
CREATE ROLE spitzli_builder NOLOGIN;
CREATE ROLE spitzli_reporter NOLOGIN;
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

The runtime checks the exact embedded migration ledger. For schema 23 to 25,
quiesce API and worker writes before taking the pre-upgrade backup. Preserve
the current binary and configuration. Apply migrations with the new binary
and start all processes on it. If reverting, restore the pre-upgrade backup
to a fresh database and start the previous binary against that database.
Reconcile any writes and provider effects accepted after the backup before
reopening traffic. Clear `socket_sessions` from a restored database when
that table is present so clients obtain fresh tickets.

Provision the `spitzli_builder` group role before applying migration 0013 on
an existing database. Create a dedicated login in this group when enabling
the local build worker.

Stop the API and both workers for migration 0015. It renames the GitHub
delivery fields to shared webhook fields and preserves recorded GitHub
delivery IDs, source fingerprints and pending builds.

Provision the `spitzli_reporter` group role before migration 0016. The
migration adds the report queue for new GitHub webhook builds. Create a
dedicated login in this group when enabling the GitHub report worker and
give only that process its `CLOUD_REPORTER_DSN`.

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

To advance the next provider observation for an operation with an unknown
outcome, use its project, operation and current generation with the restricted
operator database path. Grant each named login schema usage, ledger read
access and execution of the reconciliation function.

```sql
GRANT USAGE ON SCHEMA public TO cloud_operator_login;
GRANT SELECT ON public.cloud_schema TO cloud_operator_login;
GRANT EXECUTE ON FUNCTION public.reconcile_unknown_operation(bigint,bigint,bigint,text)
    TO cloud_operator_login;
```

```sh
server reconcile-operation "$PROJECT_ID" "$OPERATION_ID" "$GENERATION" "provider recovery verified"
```

The command returns a `reconciliation_audit` ID tied to the operator login.
It refuses leased operations and stale generations. If the operation is
already due, the command records the request and preserves the earlier due
time. The worker claims the same
operation through its usual lease, observes the pinned provider and resolves
only an observation it can verify. If the provider still cannot confirm the
effect, the operation stays blocked.

To inspect the queue without customer content:

```sql
SELECT state, count(*) AS depth,
       sum(greatest(attempts - 1, 0)) AS attempts_after_first,
       count(*) FILTER (WHERE failure IS NOT NULL) AS with_failure,
       max(now() - due) FILTER (WHERE state IN (1, 5) AND due <= now()) AS oldest_due_lateness
FROM operations GROUP BY state ORDER BY state;

SELECT count(*) FROM operations WHERE state = 2 AND lease_until < now();
```

### Queue monitoring

The `server queue-metrics` command emits a Prometheus text-format snapshot
for provisioning, builds and GitHub reports. The login needs schema usage,
ledger read access and execution of the aggregate function. Keep it
separate from API and database owner logins.

```sql
GRANT USAGE ON SCHEMA public TO cloud_metrics_login;
GRANT SELECT ON public.cloud_schema TO cloud_metrics_login;
GRANT EXECUTE ON FUNCTION public.cloud_queue_metrics() TO cloud_metrics_login;
```

Expose the output through the operator's internal collection path. The
snapshot includes waiting, leased, failed, retried and unknown records and
the oldest waiting record's age since admission. An expired build or
provisioning lease returns to the waiting gauge when it can be reclaimed.
Rows are grouped by queue alone. Checkpoints track explicit GitHub send
failures and retries from schema 29 onward. These gauges reflect retained
database records. Set staging alert thresholds after collecting real
backlog and delay measurements. [Prometheus text format](https://prometheus.io/docs/instrumenting/exposition_formats/)

## Provisioning worker

Run the API and worker as two processes using the same server binary.

```sh
server --config /etc/spitzli/api.yml api
server --config /etc/spitzli/worker.yml worker
```

Give the API `CLOUD_DSN` and the worker `CLOUD_WORKER_DSN`. Set the same
provider endpoint and `CLOUD_PROVIDER_INSTANCE` for both so the API places
apps on the instance the worker polls. The API also uses the provider for
capability discovery and workload logs. The worker uses one connection pool
of up to eight connections and has no HTTP listener. Set
`worker_concurrency: 2` in worker YAML to run two concurrent lanes. The
supported range is 1–8 and the default is 1. Running `server` without a
subcommand starts the combined API and embedded worker.

On SIGTERM or Ctrl+C the API stops taking connections and drains active HTTP
and gRPC calls for up to 12 seconds. WebSocket clients receive close code
1012, and gRPC watches receive `UNAVAILABLE` so clients can reconnect.
The standalone provisioning worker stops polling and allows up to 15 seconds
for in-flight work to finish. An embedded worker drains alongside the API.
Build and GitHub report workers stop claiming new jobs and give the current
claim up to 430 and 60 seconds respectively to finish and checkpoint. Set
the process manager's termination grace period above the applicable drain
window. Let the build supervisor signal the worker first and terminate its
children together on forced shutdown. PostgreSQL retains queued work and
fences late completion after an expired lease.

API replicas sharing PostgreSQL can redeem a ticket minted by any replica
serving the same public origin. Tickets are single-use and expire after 30
seconds. The shared caps are eight pending tickets and eight open sockets per
Cloud principal. Watches and log follows count toward a combined limit of 16
per project and eight per principal within that project. Socket leases renew while the connection is live
and expire within 30 seconds if its process disappears. Clients should
request a fresh ticket on reconnect.

The API locks a project's row for mutation admission to coordinate
permissions, idempotency, quota and desired state. The worker claims a
ready operation with `FOR UPDATE OF o SKIP LOCKED` and commits the lease
before calling the provider. On completion it locks the project first,
then verifies and updates the operation and app. The Maylily allocator
also briefly serializes ID reservations on the shared clock row. API and
worker pools use `deadpool-postgres`. A pool checkout timeout measures
waiting for a connection and SQL lock wait measures contention within
PostgreSQL.

## PostgreSQL load baseline

`just bench-postgres` runs the same concurrent create workload with one and
two Core processes on one disposable PostgreSQL server. The native fixture
provider has a fresh database for each round. The report at
`target/postgres-load.json` includes HTTP latency, queue and worker latency
from outbox event timestamps, throughput and lock waits logged by PostgreSQL
above the 5 ms threshold. The separate restart scenario kills a worker
holding a lease and checks that retries preserve the operation IDs,
reservations and provider allocations.

`just bench-workers` builds the Release binary and runs one API with a
standalone worker at 1, 2 and 4 lanes. It spreads 128 creates over eight
projects and reports HTTP latency, throughput, queue latency per project,
lock waits and database deadlocks in `target/postgres-workers.json`. It
also checks API availability through worker loss, replay after the lease
expires, and graceful SIGTERM with both in-flight and pending work.

`just bench-sustained` runs one Release API and a standalone worker with
one lane on disposable PostgreSQL. Use `just bench-sustained 2` to repeat
with two lanes. Both runs send fixed-rate traffic to eight projects with
the native fixture provider and sample queue depth at eight-second
intervals from outbox event timestamps. The report at
`target/postgres-sustained.json` or `target/postgres-sustained-2.json`
includes HTTP acceptance, queue and provider latency, lock waits above
5 ms by SQL statement, and PostgreSQL's deadlock count. The benchmark
enables worker debug logs with `RUST_LOG=info,server::application::worker=debug`
and correlates timings to the accepted operation IDs.

Stop the Core and its worker before a coordinated backup or restore. Snapshot both Core and provider DBs and protect the issuer keys separately. When restoring to another PostgreSQL cluster, provision the role names and database owner before restoring the schema and grants. Restore to fresh databases, check that provider generation and Core observed generation agree, then restart with the same provider instance and configuration. The Snowflake schema requires fresh Core and fixture databases when starting from an earlier development build.

## Workload logs

With the Docker and Kubernetes providers, a principal can read recent logs from the current app
generation once an operator grants the exact `apps.logs.read` permission. A
project viewer or deployer needs this grant as well. Use the same issuer as Core
when resolving the subject. Grant changes are idempotent and recorded in
`workload_log_grant_audit`.

```sh
server grant-app-logs "$PROJECT" "$APP" "$OIDC_SUBJECT"
server revoke-app-logs "$PROJECT" "$APP" "$OIDC_SUBJECT"
```

These operator commands use `CLOUD_ADMIN_DSN` and `CLOUD_ISSUER`. They apply
pending Core migrations in the same way as other administrative commands. A
running Core binary requires the exact migration ledger for its version.

- History uses `GET /v1/projects/{project}/apps/{app}/logs?tailLines=50` with
  the API bearer token. The default is 50, up to 100. The response carries
  `requestId`, `generation`, `records` and `truncated`. The server caps the
  page and keeps the newest records when the byte limit is reached.
- Follow uses the regular authenticated WebSocket and
  `apps.logs.v1.follow` with input
  `{"project":{"value":"…"},"app":{"value":"…"},"tailLines":0}`.
  An accepted subscription returns the generation and request ID. Records use
  the existing `event` envelope and repeat the request ID.
  `apps.logs.v1.cancel` with an empty input releases the subscription.
  A connection can follow one app alongside an operation watch.
- Each record has a source, an optional provider timestamp, a channel
  (`LOG_CHANNEL_STDOUT`, `LOG_CHANNEL_STDERR` or `LOG_CHANNEL_COMBINED`),
  a message and a truncation flag. Omitted message and truncation fields have
  the usual Protobuf JSON defaults of empty text and false. The limit is 2,048
  message bytes per record.
  Core rechecks the grant and pinned generation about once per second while
  following, including during idle periods. A subscription lasts up to five
  minutes. A reconnect may overlap or miss records. Ask for a fresh tail as
  needed. Docker rotation, replacement and deletion limit the available history.
- `workload_log_access` records authorized attempts with principal, app,
  generation, mode and request ID. Core records denied requests and stream
  outcomes as structured metadata. Workload content stays in the runtime log
  storage and the authorized response path.
- This is a local HTTP and WebSocket interface. Generated SDKs, the public gRPC
  API and MCP continue to expose the M5 methods.

### Hosted RKE2 and Rancher

Core passes a canonical project ID on private allocation, observation and
workload-log calls. The worker takes it from the durable operation, including
during reconciliation. The log path takes it from the authorized app grant.
Project-aware providers must resolve it to an operator-provisioned namespace
and reject missing, invalid or unmapped projects before calling Kubernetes.
A missing or unmapped scope is a provider configuration failure. Treat it as
retryable, because reporting an absent workload can trigger reconciliation in
the wrong namespace. The globally keyed reference and Docker providers accept
clients that omit this field. Upgrade all Core workers before enabling a
namespace-scoped provider for new allocations.

The Kubernetes provider calls the private Kubernetes API directly.
Rancher Manager operates the clusters. Give the provider its own rotatable
service identity and namespaced RoleBindings. In each project namespace an
operator creates the immutable `spitzli-project` ConfigMap with the canonical
project ID in `data.project`. The provider checks it before accessing workloads.
Its Role needs `get` on that ConfigMap, `get/create/update` on Deployments,
`get/create/delete` on Services, `get` on ReplicaSets, `get/list` on Pods
and `get` on `pods/log`. Run one provider process per set of mapped
namespaces.

On deletion the provider waits until the app has zero Pods and retains the
zero-replica Deployment as its generation fence. Preserve these objects with
the provider's cluster state. Update uses Kubernetes Recreate semantics in
this profile. Logs come from the selected generation's owned Pods and use
combined output with Pod aliases. Follow attaches to the Pods present when
it opens. Reconnect for a replacement Pod. The requested history count is
shared across the selected Pods and timestamps are per source.

For hosted acceptance, run with Rancher unavailable and with multiple replicas,
a restart and a roll-out. Verify namespace and app isolation, grant revocation,
traffic and retention bounds, and the behavior of the actual TLS proxy.
See [Hosted infrastructure](SPITZLI_CLOUD_INFRASTRUCTURE_PLAN.md#4-rancher-rke2-und-direkte-deployments)
and the [Kubernetes Pod log API](https://kubernetes.io/docs/reference/kubernetes-api/core/pod-v1/).

### Local Kubernetes development

`just test-kubernetes` uses the dedicated `spitzli-dev` Minikube profile with
the Docker driver, an explicit sandbox kubeconfig and the Minikube registry.
It creates two disposable project namespaces and short-lived provider
credentials. The test deploys images by digest through Spitzli and exercises
the app lifecycle, replay, the provider restart, tenant checks, REST log
history, live WebSocket logs and grant revocation. The Minikube profile remains
available for subsequent runs. Continue to run `just test-docker` for the
Docker provider. [Minikube Docker driver](https://minikube.sigs.k8s.io/docs/reference/drivers/docker/)

To make a Kubernetes app reachable inside the cluster, include
`"http":{"port":8080,"readinessPath":"/ready"}` in the app request. The
container must listen on its Pod interface and serve that path. The stable
Service exposes TCP port 80 to the app's named container port. The provider
waits for the readiness probe and checks the Service before confirming
readiness. Updates omitting `http` preserve the current settings. Deleting the
app removes its Service as well as its Pods.

ClusterIP scopes the address to the cluster. Hosted tenant isolation also
requires enforced ingress and egress policies for workload namespaces.
Customer domains, ingress and public TLS are separate work.
[Kubernetes readiness probes](https://kubernetes.io/docs/concepts/workloads/pods/probes/)

To run the provider independently, set `PROVIDER_LISTEN` to a loopback
address, `PROVIDER_TOKEN` to the shared gRPC credential, and
`KUBE_PROVIDER_CONFIG` to a YAML file:

```yaml
instance: local-kubernetes
kubeconfig: service-account.kubeconfig
context: spitzli-dev
image_repository: localhost:5000/example
projects:
  "123456789": spitzli-project-a
  "987654321": spitzli-project-b
```

Core uses the same instance and token with `CLOUD_PROVIDER_INSTANCE` and
`CLOUD_PROVIDER_ENDPOINT`. Use a kubeconfig with a verified CA and a service
identity scoped to the mapped namespaces.

Tilt can later rebuild and restart local Core and provider processes on file
changes. Submit test apps through Spitzli to exercise the provider and IAM.
Hosted verification remains a separate RKE2 exercise, including network and
runtime isolation, production proxy behavior and Rancher unavailability.
[Tilt local resources](https://docs.tilt.dev/local_resource.html)

### Local builds from Git

`git-builder` builds an explicit full commit ID from a local repository and
pushes the OCI image to a loopback registry. Its JSON result contains the
commit and the image reference by digest. Build progress goes to stderr.
Pass the successful image reference into the normal Spitzli app request.

```sh
cargo build --locked -p git-builder
target/debug/git-builder /path/to/trusted/repo "$COMMIT" localhost:5000/example
```

The local builder uses Docker BuildKit through `/var/run/docker.sock` and
consumes a Git archive from a temporary, clean Git directory. Its archive is
limited to 256 MiB and a build has a five-minute deadline. Use trusted
repositories and Dockerfiles with a root Docker engine. `RUN` networking is
disabled where BuildKit applies the configured network mode. Registry and
base-image access still use the builder's network. Hosted build isolation
needs separate implementation.
[Docker Buildx options](https://docs.docker.com/reference/cli/docker/buildx/build/)

### Queued Git builds in the local profile

Configure explicit source mappings in Core and start the separate
`server --config PATH build-worker` process with `CLOUD_DSN` and
`CLOUD_BUILDER_DSN`. Only this process needs access to the local Docker
engine. Use trusted repository history and an operator-controlled branch.

```yaml
builds:
  builder: /opt/spitzli/git-builder
  projects:
    "123456789":
      repository: /srv/spitzli/trusted-app
      allowed_ref: refs/heads/main
      publish_repository: localhost:5001/example
      deploy_repository: localhost:5000/example
      provider_instance: local-kubernetes
```

In the local test, the publish address is forwarded to the same registry
that Minikube reaches at the deploy address. Both mappings use the same
repository path. Staging can set `deploy_repository` to the same path on
the registry's explicit private TLS hostname. Configure the provider's
image repository and the workload's pull access for that hostname. Keep
`publish_repository` on an explicit loopback port. The public request
accepts only a full commit ID and the
existing app's expected generation. Queue with
`POST /v1/projects/{project}/apps/{app}/builds`, an `Idempotency-Key`,
an `If-Match` generation and a JSON `commit` field. Poll the returned
`Location` or read the build via gRPC, WebSocket or MCP. A successful build
returns an operation ID for tracking the separately queued deployment.

The worker checks branch ancestry, the recorded source mapping and the
builder's commit and digest. Core rechecks the submitting principal's
permission and the expected generation before updating the app. It commits
the app update, deployment operation, outbox event and build receipt in one
transaction. Build IDs correlate the audit and structured logs. Raw builder
output stays out of Core logs and API responses. On worker loss an expired
lease is reclaimable. A restarted build can publish an additional unused
image. Only the current lease can queue a deployment.

### Private HTTPS Git sources

Replace the project's `repository` entry with a `remote` entry to fetch a
private repository in the local build profile:

```yaml
remote:
  url: https://git.example.com/team/app.git
  username: build-reader
  token_file: /run/secrets/git-read-token
  ca_file: /etc/ssl/certs/internal-git-ca.pem
```

Keep the project's `allowed_ref` and registry settings. Use a short-lived,
read-only token for that repository. The token file must be owned by the
build-worker user and readable only by that user. The worker reads it per
attempt, so replacing its contents at the same path supports rotation with
the same source mapping. Omit `ca_file` to use Git's default TLS trust.

The worker fetches only the configured branch into a fresh bare repository,
with redirects and submodule fetches disabled. It checks that the requested
object is a commit reachable from the fetched branch. A force-push that
removes the commit from that history can make the build fail. The fetch has
a 45-second deadline. Git fetches branch history, so give the worker a
private temporary filesystem with suitable disk quota and cleanup for hard
crashes. The 256 MiB archive limit applies later when the builder exports the
commit.

The token stays out of the builder's arguments, environment and temporary
Git configuration. The fetcher and builder still share the worker's OS
identity. This local profile assumes an operator-controlled worker, build
binary and trusted repositories. Running customer-supplied builds requires
a separate OS isolation boundary.
[Git HTTP and credential configuration](https://git-scm.com/docs/git-config)

### GitHub push webhooks

The GitHub receiver uses the existing private HTTPS Git source. On its
project mapping, add a fixed target app, numeric GitHub repository ID and
a private file containing the webhook secret:

```yaml
github_webhook:
  app: "123456790"
  repository_id: 38191
  secret_file: /run/secrets/github-push-hook
```

Set GitHub's JSON webhook URL to `/v1/webhooks/github/{project}` on the Core
HTTPS origin. Choose push events and configure the same secret in GitHub.
Use a distinct secret per mapping, at least 32 bytes, in a file owned by the
API service user with no group or world permissions. An operator runs
`server init-build-webhook PROJECT APP` with `CLOUD_ADMIN_DSN` to create the
app's dedicated service actor, which has no OIDC identity. The receiver
authenticates the original body with `X-Hub-Signature-256` and accepts at
most 1 MiB. It accepts pushes only for the configured repository and
`allowed_ref`, and the builder requires the commit to equal the fetched
branch tip. The app generation and the service actor's deploy permission
are checked again at deployment handoff.

Core returns `202` for a new build and for a replay of its original delivery
with the same body. A different delivery for an already accepted commit is
ignored with `204`. A busy app returns `409` without accepting the delivery.
GitHub does not retry failed deliveries automatically. Redeliver after the
active build clears. Use the authenticated manual build endpoint to retry a
terminal build or to deploy a commit already accepted by webhook.
[GitHub delivery verification](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
· [GitHub redelivery](https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/redelivering-webhooks)

### GitHub build checks and deployment statuses

Install a GitHub App on the repository configured in `github_webhook`.
Grant read and write access to **Checks** and **Deployments** for the
repository. The report worker uses the App credentials for outbound status
updates. The existing per-project webhook continues to authenticate push
deliveries.

This example belongs next to `github_webhook` in the same project mapping.

```yaml
github_reporting:
  app_id: 12345
  installation_id: 67890
  private_key_file: /run/secrets/github-app.pem
  details_url: "https://console.example.com/projects/{project}/apps/{app}/builds/{build}"
  environment_url: https://my-app.spitzli.space/
```

Set `details_url` to an existing authenticated build view that checks the
user's access before showing build data. It requires all three placeholders
in the path. Omit it while staging has no build view. Set
`environment_url` to the canonical app URL once ingress
serves it, or omit it. GitHub displays these links to repository readers.
Both URLs require HTTPS and exclude credentials, query strings and fragments.

Mount the App key only in the report worker, owned by its OS user and with
mode `0600`. Run `server --config PATH github-report-worker` with that
worker's `CLOUD_REPORTER_DSN`. It authenticates to `api.github.com` and
checks that each installation token can access exactly the configured
repository. It obtains separate tokens for Checks and Deployments so either
can report while the other permission is pending. The API and build worker
do not need the App key.

Each newly accepted GitHub push queues a report for its exact commit. The
**Spitzli Build** check reports the image-build outcome and links to the
build view. After the build hands off a rollout, the worker creates a
GitHub Deployment for the app. It reports success and includes the app
URL only after the provider confirms readiness. A rollout under
reconciliation stays in progress. GitHub receives fixed status text and
the configured links. Build logs retain their existing authorization.

GitHub API failures are retried independently for each report type. The
worker logs the project, app, build ID and report type and checkpoints
successful writes in PostgreSQL. It looks up prior GitHub writes after
restart. Update both process configurations together. A changed
repository, App installation, source binding or URL leaves older reports
associated with the original configuration. Repeated webhook deliveries
reuse the original build. GitHub's check re-run action is unsupported.
[GitHub App installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
· [Check runs](https://docs.github.com/en/rest/checks/runs)
· [Deployment statuses](https://docs.github.com/en/rest/deployments/statuses)

### GitLab push webhooks

The GitLab adapter uses GitLab's signed Standard Webhooks format, introduced
in 19.0 and generally available in 19.1. It is the same adapter for GitLab.com
and self-managed GitLab. Set the webhook URL on the Core HTTPS origin to
`/v1/webhooks/gitlab/{project}`, select push events, and save the GitLab
signing token in a private file owned by the API user. Configure this project
source with `gitlab_webhook` in place of `github_webhook`. Use the same
`server init-build-webhook PROJECT APP` command for its service actor.

```yaml
gitlab_webhook:
  app: "123456790"
  repository_id: 15
  secret_file: /run/secrets/gitlab-signing-token
```

Keep the `whsec_` prefix from GitLab. The receiver verifies the signed
delivery ID, timestamp and raw JSON body, with a five-minute clock window.
It checks the numeric project ID and compares the signed project URL to the
configured private HTTPS clone URL, including host, port and full group or
installation path. Use the canonical instance URL for the clone and configure
the private CA through the Git source where needed. Each GitLab repository
binding has its own deduplication scope. The shared build queue applies the
same branch-tip, permissions and app-generation checks as for GitHub.
Use signed webhooks for this profile. A legacy `X-Gitlab-Token` alone yields
`401`. A busy app still requires a redelivery.
[GitLab signing tokens](https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens)
· [GitLab push events](https://docs.gitlab.com/user/project/integrations/webhook_events/#push-events)

### Build logs

Build output is readable only with the app's separate `builds.logs.read`
grant. An operator can add or remove it with
`server grant-build-logs PROJECT APP SUBJECT` and
`server revoke-build-logs PROJECT APP SUBJECT`, using the expected issuer
and admin database configuration. Runtime log grants and project roles do
not confer this action.

Read the latest completed attempt through
`GET /v1/projects/{project}/apps/{app}/builds/{build}/logs`. The response
includes the terminal flag, up to 32 KiB of the builder's stderr tail,
the truncation flag and the audited request ID. Core persists the log
with the fenced build result and keeps raw output from Git authentication
out of the stored log. Build output is sensitive tenant data. The local
profile retains it with its build record.
