# ADR 0001 · Identity and Cloud authorization

**Status** Accepted as a planning direction

**Scope** Review of `IAM_ARCHITECTURE_IDEA.md` and the agreed provider
strategy in the [rebuild plan](../SPITZLI_CLOUD_REBUILD_PLAN_V2.md).
Release acceptance remains a separate decision.

## Recommendation

Adopt the ownership split. Authentication providers supply identities and
gate entry to the product. Zitadel is the first provider. Core owns
workspaces, project membership, concrete resource
permissions and acceptance of cloud commands. Keep Cedar in the native
`iam` crate and have the Core enforce its decisions. Start with the modular
monolith and validate extraction boundaries when a separate service is needed.

| Boundary | Authoritative state |
|---|---|
| Authentication provider | Accounts, login, MFA, SSO, identity organizations, OAuth clients, product admission and sessions |
| Core | Issuer trust registry, identity links, Cloud principals, workspaces, membership, resource ownership, role bindings and policy revisions |
| Cedar in `iam` | Evaluation of the active policy revision against trusted inputs supplied by Core |
| Providers and workers | Execution and observation for a scoped operation assigned by Core |
| Audit | ZITADEL records identity events. Core records authorization, administrative changes and cloud operations. |

## Application access and identity lifecycle

`Admin` owns the shared product project and its clients. Use `Cloud` as the
home organization for self-service users. Provision the project grant and the
minimal `user` role before the first product login. Keep internal
administration on a separate project and audience. ZITADEL shares roles across
the applications in a project and supports delegating selected project roles
to a granted organization. Treat those roles as application admission signals.
Core membership governs workspace and resource access. [ZITADEL project roles
and grant checks](https://zitadel.com/docs/guides/manage/console/projects-overview)

Map a verified `(issuer, subject)` to an opaque Core principal. Core owns
single-use workspace invitations, role grants and the personal default
workspace per principal. A new customer can have a valid product credential
before receiving any team membership. Enterprise login policies can require a
managed identity for a specific workspace. Verify that requirement against
the identity used for the current login at invitation acceptance and resource
access. A second identity linked to the same principal has its own login
context. [ZITADEL claims](https://zitadel.com/docs/apis/openidoauth/claims)

Keep identity linking an explicit audited action. On offboarding, distinguish
disabling one linked identity, suspending the principal and revoking a
workspace membership. Preserve unrelated workspace access when a membership
ends. Support access requires a separate scoped, expiring grant with a reason.

## Provider trust and login surfaces

The Core selects a verification profile from an operator-managed registry of
trusted issuers. Several issuer instances can coexist. Each profile pins its
issuer, token purpose, resource audiences and approved endpoints. A
workspace can restrict which provider instance and external organization
satisfy its managed login policy. The signed provider context narrows those
checks. Core grants determine resource access.

Keep the login UI separate from the issuer. Our first-party UI can run on
Zitadel now. A future Spitzli issuer would be a separate authentication
service and qualify as another issuer profile. Keycloak realms and WorkOS
environments qualify individually. Standard verification and provider-specific
account operations remain separately tested capabilities. The registry,
migration and activation rules are in [section 8.3 of the rebuild
plan](../SPITZLI_CLOUD_REBUILD_PLAN_V2.md#83-auth-provider-registry-and-migration).

## Module and data model

The identity adapter produces a verified identity with issuer, subject,
audience and expiry. The Core resolves it to a typed `PrincipalId` and resolves
the target to a typed workspace, project and resource. Use an action enum for
built-in commands and a registered action ID for extensions. The `iam` crate
accepts those resolved values with trusted context and returns a decision,
reason and policy revision. The application use case enforces it.

Store identity links keyed by `(issuer, subject)`, workspace membership,
scoped principal or team bindings, and versioned policy snapshots in
PostgreSQL. Bind each project to its owning workspace and each resource to
its owning project. Each active policy revision names its schema and action
catalog revision. A first Cedar schema can cover `Principal`, `Workspace`,
`Project`, and `App`, with typed actions and parent relationships derived
from those rows. Keep policy data partitioned by workspace.

## Enforcement and persistence

- **Authenticate at the boundary.** Accept only access tokens intended for
  that API. Validate the issuer, signature, audience and lifetime, and keep
  browser-client, API and MCP audiences distinct. Test ID-token rejection
  against the deployed issuer. Use an approved introspection profile for opaque
  tokens. Require the intersection of credential scope and live Core grants
  for delegated automation on every supported transport. The current API
  path applies token scope checks in MCP mode. Qualify delegated credentials
  before offering them through the other API transports.
  [OAuth Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html)
  · [ZITADEL introspection](https://zitadel.com/docs/guides/integrate/token-introspection)
- **Resolve authority in Core.** Derive tenant and resource ancestry from
  authoritative storage. Check current membership before constructing Cedar
  entities. Use typed principal, resource and action IDs. Extension actions
  resolve through the registered capability and exact approved grant. Keep
  app workload logs and build logs separately authorized.
- **Evaluate a versioned policy set.** Start with built-in roles and
  project-scoped grants. Define a Cedar schema for supported actions, resource
  kinds, hierarchy and trusted context. Validate policies before publishing a
  revision. Load each decision from one consistent revision. A matching
  `forbid` overrides permits. The Core treats any Cedar evaluation diagnostic
  as a denial, as the current evaluator already does. Cedar skips failed
  policies by default. Cache compiled policy sets by workspace and revision.
  Start with live grant reads for authorization decisions.
  [Cedar evaluation](https://docs.cedarpolicy.com/auth/authorization.html)
  · [Cedar validation](https://docs.cedarpolicy.com/policies/validation.html)
- **Serialize grant changes and command acceptance.** Authorize against live
  grants inside the mutation transaction. Coordinate project and inherited
  grant writers with the same scope lock or revision check used at admission.
  Persist the accepted operation and audit evidence with the resource change.
  Reauthorize before returning a replayed receipt. Use RLS and restricted
  database roles as a second tenant filter. The API sets project context from
  trusted application logic. RLS scope alone conveys no grant.
- **Keep service boundaries explicit.** A worker receives the assigned
  operation, tenant, target generation and action using its own service
  identity. Record the actor and policy revision for attribution. A remote
  consumer verifies its audience and operation scope, then uses idempotency
  and fencing. Avoid exposing generic writes to the membership or policy
  tables through an extracted service.

The current tree validates RS256 access tokens locally and separates API and
MCP audiences. The evaluator uses built-in policies, boolean grant context
and empty Cedar entities. The API checks project grants and reauthorizes
receipt replay. Workers use a separate database role and leased jobs.
Typed schema-driven policy revisions, user-managed roles and identity
suspension enforcement are proposed additions.
[Verifier](../../apps/server/src/identity.rs) ·
[IAM evaluator](../../crates/iam/src/lib.rs) ·
[Admission](../../apps/server/src/storage/postgres/mod.rs) ·
[Worker queue](../../apps/server/src/storage/postgres/queue.rs)

## Revocation, credentials and recovery

**Cloud grants.** Target the first protected decision after a committed grant
change, including through another replica. Read authoritative grants at that
boundary. For open subscriptions, specify the recheck trigger and maximum
delay. Test revocation during discovery, replay and streaming.

**Identity and token revocation.** A locally validated JWT can remain usable
until expiry after an upstream session ends. Set and test an access-token
lifetime and a limit for learning about suspension. Decide which privileged
actions require an online check, including what happens if the issuer times
out. A Core suspension provides a local enforcement point once committed.
Keep JWKS caching bounded and test rotation and unknown keys.

**Durable operations.** Accepted desired state is still an authorized
instruction for Core to reconcile. Preserve that contract as the default.
Offer separately authorized cancellation for operations that can still be
cancelled. Decide which destructive or one-shot commands require an
additional check before their first external effect. When a provider outcome
is uncertain, the scoped worker can still observe and recover the operation.

**Automation.** Cloud service-account principals and grants belong to Core.
Prefer short-lived, audience-bound workload credentials from a trusted issuer
where available. Use a separate ZITADEL service identity for identity
provisioning. Evaluate native Cloud API keys only for clients that require
them. If introduced, use scoped, expiring and revocable secrets with verifiers
stored in Core and per-key audit attribution. [ZITADEL service identities](https://zitadel.com/docs/guides/integrate/service-accounts/authenticate-service-accounts)

### Predefined and custom workspace roles

A role groups named permissions. Workspaces can assign the predefined
Reader, Writer, Admin and Owner roles using the stable keys `viewer`, `operator`,
`deployer` and `owner`, or define custom roles from
the Core app permission catalog. Role management and assignment require
workspace ownership. Custom role IDs and bindings are scoped to one
workspace. The Cedar evaluator consumes resolved permissions and retains
a fixed policy for recognized actions.

Owner is an active membership role. A workspace can have multiple
owners. Owner changes serialize on the workspace and recheck authority
after acquiring its lock. An account-managed workspace keeps at least
one owner. Personal default selection is separate from ownership, and
projects continue to belong to the workspace through owner changes.

Role edits use an expected revision. Invitations pin the selected custom
role revision. A stale invitation cannot grant a revised permission set.
Role changes apply to current members on their next authorization check.
Disabling a custom role stops its permissions and retains its identity
for reassignment and audit. Explicit project, team, extension and log
grants remain independent of role edits. Membership revocation applies
the workspace-wide deny.
[Google Cloud IAM roles overview](https://docs.cloud.google.com/iam/docs/roles-overview)

### Scoped MCP delegation

Each user approval creates a separate, revocable Core grant. The pilot
allows the `apps.read` action on selected projects. The login bridge
records the grant and the authorization code fingerprint before redirecting
the browser. The token bridge exchanges the code with the issuer using
the client's PKCE verifier and binds the exact signed access token to
that grant before releasing it. Both bridges use separate service
credentials. Core stores hashes and the lifecycle request IDs.

Enforcement intersects token scopes, the immutable grant's action and
project records, and live Cedar authorization. Discovery starts from the
selected projects. Each protected call checks expiry and revocation when
resolving the actor. A later approval never replaces an older grant. New
permissions need a typed action and explicit consent. Deployment should
have its own action, so deploy-only integrations can stay within that
capability. App-scoped grants and log delegation are future additions.

### Workload Identity Federation

Add keyless authentication for CI jobs and workloads alongside Core
service accounts. A workspace owns a workload identity pool. Each provider
in the pool pins a trusted issuer, an exchange-only audience, allowed
algorithms, a token age limit and conditions on verified claims. For a
first provider, use GitHub Actions OIDC with both the immutable repository
and owner IDs. A binding can further restrict a workflow, ref or protected
environment. Apply the same model to GitLab or a registered Kubernetes
issuer using that provider's stable identifiers.
[Google workload identity federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation)

The workload exchanges an external assertion for a short-lived Spitzli
credential at a dedicated token exchange endpoint. Start with explicit
impersonation bindings to a Core service account in the same workspace.
The token grants are the intersection of requested scopes, the binding,
and the service account's current grants. Service accounts keep their
own lifecycle and can have several authorized workloads. Direct grants
to federated principals can be added if a product needs them.
[OAuth 2.0 Token Exchange](https://www.rfc-editor.org/rfc/rfc8693)

The first Core broker is opt-in. It exchanges verified GitHub Actions
assertions for opaque credentials that last at most two minutes and permit
app listing on a single explicitly granted project. The grant belongs to
the binding and is checked alongside the current provider and service
account. The demo exercises grant management with synthetic users.
A dedicated test verifies signed assertions and replay protection locally.

Select providers from the configured registry before discovery or JWKS
fetch. Bind exchanged credentials to the provider, binding, workload
subject and effective service account. Start with opaque, hashed tokens
with a maximum lifetime of 15 minutes and live revocation. Test reused
assertions, wrong audiences, wrong immutable tenant or repository IDs,
deleted bindings and cross-workspace targets. Audit the workload, effective
principal, decision, grant and request ID. Keep assertion and token contents
out of logs. The exchange has its own credential profile and cannot
bootstrap a human account.

## Threat model and acceptance evidence

| Failure mode | Evidence required |
|---|---|
| Project ID substitution or tenant context left on a pooled connection | Two workspaces with separate principals. Deny direct access, list leakage, replay leakage and access after pooled connection reuse. |
| Product or provider credential used in the wrong API | Reject ID tokens, incorrect audiences, forged subjects, expired tokens and provider-to-public credential substitution. |
| Escalation through delegated roles or extension installation | A tenant cannot assign a grant outside its allowed scope. New extension actions get explicit approval and cross-tenant negative tests. |
| Missing authorization input or a broken policy revision | Reject invalid activation, deny diagnostic errors, exercise rollback and verify `forbid` takes precedence under the pinned Cedar version. |
| Stale grants or bearer use after offboarding | Test live grant removal across replicas, retained access to unrelated workspaces, open subscriptions, identity unlink and whole-principal suspension. |
| Retry with stale authority or ambiguous provider side effects | Test reauthorized receipt replay, revocation racing command admission, cancellation, stale worker fencing and scoped recovery after a lost response. |

Log request correlation, actor, scope, typed action, outcome and policy
revision for privileged decisions. Record operation IDs and determining
policy IDs where available. Keep diagnostic details out of public errors.
Exclude credentials, recovery codes and raw tokens from logs and audit
records.

## Delivery plan and decisions still open

1. **Qualify the current baseline.** Keep preset roles and project RLS.
   Add the identity-lifecycle, token separation, tenant and mutation-race
   checks before customer onboarding. Agree on token, suspension and stream
   revocation bounds. Choose the command categories that require a second
   authorization check before execution.
2. **Type and version the authority boundary.** Add a typed action catalog,
   Cedar schema, immutable policy revision selection and audit correlation.
   Compare decisions against the existing built-in roles, including denial
   cases and failed policy activation. Define the first supported resource
   hierarchy and `forbid` semantics.
3. **Expand from tested needs.** Qualify workload identity and delegated
   administration, then bounded custom roles when required. Reuse the same
   acceptance suite if moving a consumer into a private service. Decide
   separately whether native Cloud API keys and customer-authored policies
   are needed.

Amend [section 4.1 of the rebuild plan](../SPITZLI_CLOUD_REBUILD_PLAN_V2.md#41-module-and-service-boundaries)
with the scoped operation contract if a service is extracted. Add the
revocation, schema validation and onboarding decisions to section 8 and
record their release tests in [acceptance](../acceptance.md).

The review used the documented self-hosted ZITADEL 4.21.0 deployment and
the repository's Cedar 4.15.0 pin. Cedar is Apache-2.0. ZITADEL's upstream
server license is AGPL-3.0-only with documented component exceptions. Check
the exact distributed components and applicable license terms at release,
including the modified hosted login. Deployment qualification must verify
issuer configuration and behavior on the pinned version.
[ZITADEL licensing](https://github.com/zitadel/zitadel/blob/main/LICENSING.md) ·
[Cedar licensing](https://github.com/cedar-policy/cedar/blob/main/LICENSE)
