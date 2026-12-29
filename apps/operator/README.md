# Spitzli Cloud operator panel

For the installation-scoped staff directory, roles and service tokens, see [Operator IAM](iam.md).

The first setup page shows the database connection and configuration
revision. Staff can edit provisioning concurrency and choose a configured
storage backend as the default for an existing purpose. Workspace overrides
stay in the configuration. Revision checks reject stale saves. Changes to
worker concurrency take effect on worker restart.

When Core's config service has an approved extension with an
`installation_settings` contribution, the setup page links to
`/plugins/default`. Other provider instances use `/plugins/{instance}`.
The form is generated from the Protobuf-derived configuration schema of the
approved revision. Scalar fields are editable. Nested messages, lists and
maps are shown read-only and kept on save. Saves use the same CSRF,
revision and audit path as the wizard. Keep credentials out of plugin
settings.

Run the panel behind an HTTPS reverse proxy. Keep the
panel and the configuration API bound to loopback. Configure the Staff
OIDC profile through the Core YAML `operator_identity` section.
Use a dedicated public staff client with S256 PKCE, JWT access tokens and
the exact callback `https://ops.example.com/api/auth/callback`. Mount a
dedicated 32-byte session key encoded as 64 lowercase hexadecimal characters
and readable only by the panel's service user.

```json
{
  "origin": "https://ops.example.com",
  "coreOrigin": "http://127.0.0.1:8090",
  "issuer": "https://auth.example.com",
  "clientId": "STAFF_OPERATOR_CLIENT_ID",
  "scopes": "openid email urn:zitadel:iam:user:resourceowner urn:zitadel:iam:org:project:id:STAFF_RESOURCE_ID:aud",
  "sessionKeyFile": "/run/secrets/operator-session.key",
  "bind": "127.0.0.1",
  "port": 3001
}
```

```sh
bun apps/operator/server.ts /etc/spitzli/operator.json
```

Keep OAuth callback query strings and cookies out of proxy logs. Run
`just test-config` for the local staff, wizard and customer registration
flows against Core and PostgreSQL.

## Sharing the Console origin

By default the panel runs at `/` on its own origin. To serve it at
`https://console.example.eu/operator`, set these fields in `operator.json`
and keep the other staff settings from the example above.

```json
{
  "origin": "https://console.example.eu",
  "basePath": "/operator"
}
```

Omit `basePath` or set it to `""` for the default. A nonempty value must match
`^/[a-z0-9-]+$` with no trailing slash. Keep `origin` free of paths. The panel
compares POST origins against this exact value.

Run Console and Operator as separate processes with separate session keys and
OIDC clients. Reserve the chosen path at the gateway. Route both `${basePath}`
and `${basePath}/*` to Operator **without stripping the prefix**, including
assets and callbacks. Route the remaining paths to Console. Register
`https://console.example.eu/operator/api/auth/callback` as the exact redirect
URI of the staff client at the identity provider. Leave the Console callback
at `https://console.example.eu/api/auth/callback`.

The mounted panel sets host-only `__Secure-spitzli-operator-*` cookies with
`Path=/operator; Secure; HttpOnly; SameSite=Lax`. The default deployment keeps
`__Host-spitzli-operator-*` because `__Host-` requires `Path=/`. Browsers also
send root-scoped Console cookies to the panel. Each app reads only its own
session cookies and binds sealed values to their names. The settings page
at `/settings` shares the host's `spitzli-theme` and `spitzli-locale` preference
cookies with the Console. Include `profile` and `email` in the staff scopes
to display both fields from ZITADEL UserInfo. Both apps share a browser
origin, so only use this deployment when you trust scripts on that origin
with staff access.

Paths in the rest of this guide are relative to the panel mount. For example,
open `/operator/identity` for the identity settings in this deployment.

## Identity settings

Open `/identity` to manage a configured Zitadel installation. The page
lists the available instance and organization settings. It edits signup,
password, lockout, domain, MFA and session policies, links, feature flags,
standard organization and language, branding colors, notification text,
Login V2 translations, token lifetimes, code generators and SMTP sender
details. Existing external login providers can be assigned to login
policies. Organization policy overrides can be reset where Zitadel offers
that operation.

For interactive ZITADEL administration, configure the embedded provider on
the private config-serve process. Use the actual numeric ZITADEL API project
ID from this issuer for `operator_identity.identity_api_audience`. Keep the
dedicated Operator resource audience and client ID unchanged. Request
`urn:zitadel:iam:org:project:id:zitadel:aud` alongside the existing audience
and resource owner scopes in the Operator and account OIDC clients. Sign in
again after changing scopes. The product API client keeps its original scopes.

```yaml
identity_management:
  provider: zitadel_staff
  origin: https://auth.example.com
  subjects: [STAFF_SUBJECT_ALLOWED_TO_MANAGE_IDENTITY]
  allow_instance_settings: true
  login_redirect_origins: [https://console.example.com]
```

This mode binds the verified staff authorization to a single request.
The provider origin must match the staff issuer. The existing subject and
home organization checks and the user's own ZITADEL permissions apply.
No service token is needed for administration. The separate invitation
credential retains its original scope. The account screens use the signed-in
user's Auth API under `/auth/v1/users/me`. Their forms cannot choose a target
user. Passkey enrollment requires native WebAuthn JSON support.

Configure the adapter on the private `config-serve` process with its own
short-lived or rotatable Zitadel management credential:

```yaml
identity_management:
  provider: zitadel
  origin: https://auth.example.com
  token_file: /run/secrets/zitadel-management.token
  subjects: [STAFF_SUBJECT_ALLOWED_TO_MANAGE_IDENTITY]
  organization_ids: ["123456789012345678", "123456789012345679"]
  allow_instance_settings: true
  login_redirect_origins: [https://console.example.com, https://login.example.com]
```

The credential file must be private and owned by the service user. The
Staff subject list here is checked in addition to `operator_identity`.
Only the designated subjects can use the adapter. When `organization_ids`
is omitted, the adapter can manage the organizations visible to its
Zitadel credential. Set `allow_instance_settings` to enable global changes.
Login redirects may point to the issuer itself or an approved origin in the
list. Keep a working native admin recovery route when changing login or MFA.

Grant the config database role only the audit operations it needs:

```sql
GRANT EXECUTE ON FUNCTION
  begin_identity_settings_change(text,text,text,text,text,text,text,jsonb),
  finish_identity_settings_change(text,text,text)
TO your_config_service_role;
```

Core compares the current provider state before applying changes, records
the Staff identity and request ID, and reads back the result. A provider
timeout can leave the result unconfirmed. Read the setting again before
retrying. The provider APIs lack a conditional write, so edits made directly
in the native console can still race with a save. Credentials, keys,
organization lifecycle and domain verification challenges, asset uploads,
and the creation of new SMTP or IdP integrations use their native management
flows. SMTP sender changes retain the configured server and authentication.

## Operator API reference

Open `/docs` on the operator panel. Both the Scalar page and
`/docs/openapi.json` require a Staff session that the private operator API
still accepts. The reference covers installation and plugin configuration.
The panel serves Scalar locally from the pinned dependencies installed by
`bun install --frozen-lockfile`. Use the private config-serve listener for
requests to the documented endpoints.

## Installation updates

`/updates` compares the current Fleet-confirmed installation with a signed
release catalog. It shows component versions for Core, UI, plugins and other
services. The operator confirms a compatible **deployment bundle**. A plugin
compiled into Core is updated within that bundle. The controller applies a
pinned GitRepo commit and the page re-observes Fleet after the rollout. This
also works when an update restarts the operator UI or Core.

The release publisher records deployment commit SHAs, component versions and
artifact SHA-256 digests in the catalog. The catalog belongs to one named
installation and expires. Each destination explicitly lists its accepted
predecessor commits and has a strictly higher sequence. Publish metadata only
after the release's deployment manifests pin their image digests and qualify
configuration, schema migrations and recovery. Keep the signing key with the
release approver. Put the matching Ed25519 public key in the controller's
configuration. To edit or rotate the trust anchor, update it as part of the
operator-managed controller deployment.

```json
{
  "schemaVersion": 1,
  "installation": "cloud-staging",
  "target": { "namespace": "fleet-default", "name": "cloud", "uid": "fleet-gitrepo-uid", "specSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" },
  "expiresAt": "2030-01-01T00:00:00Z",
  "releases": [
    {
      "revision": "1111111111111111111111111111111111111111",
      "sequence": 1,
      "from": [],
      "components": [
        { "id": "core", "title": "Spitzli Core", "kind": "core", "version": "0.1.0", "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
      ]
    },
    {
      "revision": "2222222222222222222222222222222222222222",
      "sequence": 2,
      "from": ["1111111111111111111111111111111111111111"],
      "components": [
        { "id": "core", "title": "Spitzli Core", "kind": "core", "version": "0.2.0", "digest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
      ]
    }
  ]
}
```

Set the example expiry to a date no more than 31 days ahead. Generate `target`
from the controller configuration with `bun tools/sign-update-catalog.ts
--target updates.json`, then sign:

```sh
bun tools/sign-update-catalog.ts releases.json approver-ed25519.pem catalog.json
```

The controller accepts `catalog.file` or an HTTPS `catalog.url`. Its `fleet`
settings identify the API origin, GitRepo namespace, name, UID, private `tokenFile`,
optional `caFile`, and the complete approved `expectedSpec` with `revision`
omitted. Capture the canonical spec from the managed GitRepo, including any
API defaults. Access is limited to this one pinned target. Grant its service
account `get` and `patch` only on the named `gitrepos.fleet.cattle.io` resource.
Materialize projected service-account credentials in an owner-only file and
rotate it as the credential changes.
Keep the controller independent of the workloads it updates. Before enabling
it on a live installation, hand deployment ownership to Fleet for the entire
bundle. The existing UI workbench updater currently owns its UI Deployment.

```sh
bun apps/operator/update-controller.ts updates.json /run/secrets/update-bridge http://127.0.0.1:8090
```

Set `SPITZLI_OPERATOR_UPDATES_ORIGIN=http://127.0.0.1:8098` and
`SPITZLI_OPERATOR_UPDATES_TOKEN_FILE=/run/secrets/update-bridge` for the
operator panel. Use a private file containing 64 lowercase hex characters.
The bridge is loopback-only and Core re-authorizes staff on each request.
Catalog approval authorizes a forward transition and the request sets only
`spec.revision`, with Kubernetes resource-version and prior-commit tests. The confirmation
also binds the signed release currently shown to the operator.
Fleet must observe the desired commit and generation and report ready bundles
and clusters before the panel displays the new inventory. Use the existing
installation recovery runbook for rollback or a stalled Fleet rollout.

`just demo-ui` has an **Updates** page with an isolated signed catalog and
simulated Fleet reporting. `just test-demo-ui` verifies signature rejection,
operator authentication at the bridge, explicit confirmation and a stale
update conflict. It runs without a production Fleet credential.

## Customer invitations

`/customers` invites a customer company: company name, slug, contact email and
the contact's name. Core asks the identity plugin for a provider organization
and its first account (`InviteOrganizationAccount` with the provisioning key
`organization-invite-customer-<operationKey>`, invitation mail sent) and
records the invitation. Nothing exists in Core yet besides that record.

1. On the contact's first Console sign-in, Core onboards a new organization
   with the invited account as owner and links it to the provider
   organization (`POST /v1/account/customer-setup/join`). The Console calls it
   only while the invitation is `invited`; afterwards a join only reports the
   state. A refused join (409) is logged and recorded, commits nothing (no
   principal, no identity) and never blocks the sign-in. The token's admission
   claim must name the invited provider organization and its email must match
   the invitation. The join erases the contact's given and family name; the
   email stays until the organization is archived.
2. **Einrichtung starten** on the Console account page
   (`POST /v1/account/customer-setup/start`) orders the setup once. It locks
   the organization first and then checks that the caller is still its owner
   or admin (409 `onboardingRecovery` otherwise). With an
   active SaaS-mode offering this creates the one instance of the
   organization under the invited slug; without one, the legacy installation
   job. Without an active SaaS plan Core answers 503 (`saasPlan`), orders
   nothing and the invitation stays joined. A replay uses the recorded instance ID
   even after a SaaS switch. Only an instance of the current SaaS offering
   in this organization with the invited slug can replace a deleted owner
   or satisfy a first start. Core records its ID and reports its state.
   Deletion in progress answers 409 (`instanceDeleting`). The
   instance always uses the invited slug: if that slug became unavailable,
   Core answers 409 (`slug`) and never falls back to an `i<id>` slug. An
   active plan whose offering does not fit answers 409 (`saasPlanMismatch`).
   The setup status (`GET /v1/account/customer-setup`) shows organization
   and instance data only while the caller is still a member.

The verified token's issuer and subject select the invitation; request
bodies never name an organization. Slugs must pass the instance slug rules
and reserved list and may not be used by an organization, instance or other
invitation. While an invitation is pending, invited or joined, its slug is
reserved for organization creation and renames and for instance creation. One
advisory lock per slug serializes all of them: each path takes the lock first
and checks organizations, instances and invitations afterwards, which needs
READ COMMITTED (a fresh snapshot per statement; other isolation levels are
refused). A joined organization
keeps its slug until the setup has started. The form carries an operation key;
a key reused with other inputs answers 409. A failed or lost submission stays
in the list as **Identitätsanbieter unbestätigt**: **Erneut versuchen**
(`POST /v1/operator/customer-invitations/{id}/retry`) repeats it with the
stored key and inputs. The list pages with `?before={id}` (50 per page).

Provider calls for one invitation are serialized. Each attempt claims the
invitation (`inviting_since`, `inviting_request`); a second attempt within two
minutes answers 409 (busy). Only a definite result ends the claim: success or
a refusal (`invalid`, `conflict`, `forbidden`, `rejected`, `unsupported`). An
unknown outcome (`uncertain`, `unavailable`, a Core timeout of 30 s) answers
502 and keeps the claim; retry after two minutes. A claim that lapses without
a result counts as ambiguous: the call may have created the organization.

Core, the panel and SQL trim surrounding Unicode White_Space from names and
emails before validation. Core and the plugin validate the same way: names (company, given, family) of
at most 100 bytes, an ASCII email of at most 200 bytes with a local part of at
most 64 characters and a dotted domain, normalized to lower case, and no
control characters in names. The provider organization name `<name> · <slug>`
must also pass the plugin's 200-character rule. The table checks repeat these
rules and the operator panel checks them before calling Core. The shared
boundary cases live in `tests/customer-invitation-limits.json` and are used by
the Core unit test, the panel test and the sandbox evidence.

**Widerrufen** (`DELETE /v1/operator/customer-invitations/{id}`) ends a
pending or invited invitation in Core first, also while the identity provider
is unavailable: the slug is free, the contact data is erased, the account is
no longer admitted, and the provider removal is marked. Core calls
`RemoveOrganizationAccount` to remove the invited account. The ZITADEL plugin
deletes only the user whose ID it derives by HMAC from the provisioning key.
It never deletes the organization or other users. It tries to deactivate an
empty organization, which remains in ZITADEL even if deactivation succeeds.
Deactivation failure does not change the account result.

On a successful plugin call, `organizationId` is the key-derived organization
ID. `removed: true` means the invitee was deleted and `removed: false` means
the invitee was absent at that observation. Core also returns false when no
deletion was reported (for example, on a hold or repeat request). Use
`cleanupPending` to determine whether cleanup is complete.

Before every removal (revoke, sweep, late invitation result) Core
calls `CheckOrganizationAccountInvitations` and requires
`removal_guard: true`; older plugins ignore `allow_verified_accounts` and may
delete every account of the organization. Core also compares the
invitation's provider instance and issuer with the configured plugin
(`provider_changed`) and refuses while another Core organization that is not
archived is linked to the provider organization (`linked_elsewhere`). If the
provider returned an organization or account already bound elsewhere, Core
retains the conflicting external ID separately. Revocation and expiry then
block removal with `linked_elsewhere`, even with staff confirmation.
The plugin decides about accounts, and Core sends
`allow_verified_accounts: false` unless staff confirmed:

| Plugin answer | Core |
| --- | --- |
| `FAILED_PRECONDITION`, `spitzli-reason: verified_account` | Held (`verified_account`, code `accountVerified`). The account shows verification or sign-in setup activity. Only **Bewusst entfernen** (`DELETE …/{id}?confirm=verified-account`) sends `true`. |
| `FAILED_PRECONDITION`, `spitzli-reason: foreign_account` | Held (`foreign_account`); code `foreignAccount`. No override, also not with a confirmation: resolve it manually in ZITADEL, then **Erneut prüfen**. |
| no `removal_guard` | Held (`removal_unguarded`); code `removalUnguarded`, nothing called. Upgrade the plugin, then **Erneut prüfen**. |
| `UNAVAILABLE`, `spitzli-reason: removal_read_unavailable` | Nothing written; retried after a backoff. |
| `ABORTED`, or `UNAVAILABLE` without a reason | Uncertain; retried after a backoff, and the next "nothing there" waits for its recheck. |

A held cleanup is never retried by the sweep; a staff retry (the same
`DELETE`) lifts it once the plugin no longer refuses. The confirmation is
audited (`verified_account_confirmed`) and stays until the removal succeeds,
also across a blocked or failed attempt; the sweep then removes with it. A
repeated identical hold counts on the previous event within ten minutes.

The answer is 200 once the removal is confirmed and 202 while it is pending
(`cleanupPending`, `failure`, and `code` for a hold). While an invitation call
is active (`provider_call_running`) or the provider ID is unknown
(`provider_id_unknown`), cleanup stays pending without a removal call. If no
result arrives, the list shows **Anbieter-ID unbekannt**. Check ZITADEL for
the invited account under the invitation's provisioning key. Confirm that
the invitee is absent. Leave the organization and any other accounts intact.
Only then select **Manuellen Abgleich bestätigen**
(`POST /v1/operator/customer-invitations/{id}/reconcile`). This requires the
same staff allowlist and invitation permission as revoke. It records
`reconciled` with the staff identity and request ID and closes the pending
cleanup without calling the provider or asserting removal. It rejects active
calls, known IDs and conflicting bindings. A late result reopens cleanup.

Before each removal Core rechecks the binding and commits a two-minute lease.
The claim records `cleanup_requested` under the request ID. Core requires
more than 35 seconds remaining for the 30-second RPC. An uncertain outcome
keeps the lease until expiry, blocking other links and removals. Core records
stale or expired responses as `cleanup_discarded`. An absent invitee needs another
observation started at least five minutes after the first observation started
(`cleanup_recheck_at`). A refusal or unknown result restarts that requirement.
A failed removal backs off (`next_cleanup_at`: 1, 2, 4 … minutes,
at most one hour). A pending row shows **Bereinigung wiederholen** (the same
request). A revoke while the invitation call still runs leaves the cleanup
pending; when that call returns, Core keeps its provider reference, removes
the invitee if safe and answers 409. A joined invitation is not revoked (409);
once its organization is archived, **Konto beim Anbieter entfernen** removes the
invited account the same way. A confirmed removal (`providerRemoved` in
the list) is not repeated: a later request answers 200 without a provider call.
Core blocks links while cleanup of a revoked or expired invitation is pending,
even after a removal lease expires. The issuer and external organization ID
remain reserved permanently after confirmed cleanup, including after late results. A new link to that retained ZITADEL organization will conflict.

Invitations that are not joined within 30 days expire: the slug is free, the
contact data erased and the provider removal pending. `config-serve` sweeps
every 10 minutes (`CLOUD_INVITATION_EXPIRY_SECONDS` overrides that for tests),
also without an identity connector: it expires lapsed invitations, logging
`customer_invitations_expired` with the count and request ID, and repeats up
to 20 due removals through the inviting plugin, the longest-waiting first.
Database errors of the sweep are logged (`customer_invitation_expiry_failed`,
`customer_invitation_cleanup_failed`).

`customer_invitation_events` records invite, provider confirmation, join,
start, revoke, cleanup, provider removal (`removed`, `remove_failed`), expiry
and every refusal with a fixed code (for example `provider_uncertain`,
`slug_unavailable`, `operation_key_closed`, `token_email_differs`,
`start_no_saas_plan`), the actor (`staff` with issuer and subject, `account`
with its principal, or `system` for the sweep) and the request ID. Refusals of
a key that has no invitation (a taken slug) are recorded under the operation
key. Identical consecutive refusals within ten minutes (same staff issuer and
subject) count on one row
(`repeats`, `last_at`, `last_request_id`). Logs carry a pseudonym of the staff
subject, never the subject itself. The join's `identity_organization_link_audit` row names the invited
account, not the inviting staff member.

Use canonical issuer URLs without trailing slashes, credentials, query strings,
fragments or default ports. Use lowercase ASCII hosts (Punycode for IDNs) and
compressed IPv6. Migration 0067 stops on legacy aliases. Verify ownership and
resolve affected identities and organization links before retrying. Token
issuers must still match exactly. Providers whose issuer ends in `/` (including
some Auth0 configurations) are unsupported. Removing the slash changes the issuer.

The link of a joined organization records the invitation's provisioning key
as provenance. The identity plugin manages that provider organization and
refuses `EnsureOrganization` for invitation keys, so Core never provisions
such a link again: **provision** (and its reconcile) answers 409. After a
detach, link the organization by its external ID instead.

Enable it on the organization binding of the identity plugin, which must
implement invitations and removal, with provisioning and instance-wide scope
(no `organization_ids` list; Core refuses that combination at startup):

```yaml
identity_provider:
  organizations:
    plugin: zitadel
    subjects: [STAFF_SUBJECT]
    allow_provisioning: true
    allow_account_invitations: true
```

The Console account profile keeps admission control. Its
`required_userinfo_claim` names the resource-owner claim and the home
organization; `admit_linked_organizations` additionally admits accounts whose
claim names a provider organization with an open (invited, not expired)
invitation, or that the Core links to an organization that is not archived.
After the join only the link counts, so a detach or an archive ends the
admission. A join requires that claim to equal the invitation's
provider organization, so invitations need it:

```yaml
accounts:
  audience: ACCOUNT_AUDIENCE
  client_id: ACCOUNT_CLIENT
  userinfo_url: https://login.example/oidc/v1/userinfo
  required_userinfo_claim:
    name: urn:zitadel:iam:user:resourceowner:id
    value: HOME_ORGANIZATION_ID
  admit_linked_organizations: true
```

Grant the config database role:

```sql
GRANT EXECUTE ON FUNCTION
  claim_maylily_window(), operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
  operator_finish_customer_invitation(text,text,text,text,text,text,text),
  operator_list_customer_invitations(bigint,text),
  operator_read_customer_invitation(bigint),
  operator_revoke_customer_invitation(bigint,text,text,text,text,text,boolean),
  operator_reconcile_customer_invitation(bigint,text,text,text,text,text),
  operator_claim_customer_cleanup(bigint,text,text,text,text,text),
  operator_customer_invitation_removed(bigint,text,boolean,text,text,text,text,text,text),
  operator_customer_invitation_cleanups(text,text),
  expire_customer_invitations(text)
TO your_config_service_role;
```

## SaaS plan

On `/setup`, **SaaS-Plan** shows the effective plan, staged versions and
the offering revisions that pin each version. Unmanaged installations use
the file fallback, if configured. Activating or disabling a plan takes
control of that selection, including when there is no file plan.

1. Prepare an offering with an active revision that pins the staged plan.
   Uploading new bundles remains an Operator API operation
   (`PUT /v1/operator/saas`, action `stage`).
2. Choose **Plan aktivieren** and immediately enable SaaS mode under
   **Angebot bearbeiten** on the linked offering. Until a SaaS offering
   has an active revision, customer setup uses the legacy installation job.
3. To stop without a replacement, choose **Plan deaktivieren** before
   turning off SaaS mode. New customer setup cannot start while disabled.

The panel checks `namedStaff` on an authenticated SaaS snapshot for each
change and sends the displayed SaaS revision in `If-Match`. Older Core
versions without this field leave the card read-only. The raw API still
supports service credentials for automation. An unmanaged file plan can
appear as `fallbackSpec` before its bundle has been staged.

## Offerings and instances

`/offerings` lists offerings with visibility, SaaS mode and revisions. Staff
create offerings, add a revision by pasting or uploading a YAML or JSON
specification and approve and activate a revision. The editor highlights syntax
and loads uploads into the draft for editing. Press Escape then Tab to leave
the editor. Without JavaScript the textarea and file upload still work.
Core's validation error is shown next to the submitted text.

Bun bundles CodeMirror and the YAML parser into the Operator server via
`editor-bundle.ts` at transpile time. Source deployments need the pinned root
dependencies and the editor sources. Bundled deployments serve the embedded
script at `/editor.js` under the configured mount.

`/instances` lists instances across
organizations with state, offering and organization filters.
`/instances/{id}` shows status, non-secret values, secret status and the
secret event trail. A secret whose field policy is `reveal_with_reason` can
be shown once a reason is entered; the customer sees the reason and the staff
identity in the instance's secret log.

To set the cancellation window for a revision, include this optional section
in the schema-1 specification sent as `spec` to
`POST /v1/operator/offerings/{offering}/revisions`:

```yaml
lifecycle:
  delete_grace: 604800
```

Use whole seconds (604800 is seven days). The operator API returns 400 for
values outside the inclusive installation limits. Configure both `api` and
`config-serve` identically in the installation YAML. The required order is
`0 <= instance_delete_grace_min_seconds` (default 3600) <=
`instance_delete_grace_seconds` (default 86400) <=
`instance_delete_grace_max_seconds` (default and hard limit 2592000).
Before upgrading an installation with a default below one hour, explicitly
lower the minimum. A minimum of zero permits irreversible immediate deletion.

Each instance keeps its own revision. At deletion time Core clamps its
duration to the current installation limits, using the current default if
the revision omits `lifecycle`. Later changes leave scheduled deletions untouched.
`GET /v1/operator/offerings` returns `deleteGraceSeconds` on each revision.
Instance reads include the effective seconds and, once scheduled, the
`deleteAfter` Unix timestamp. The delete job records the applied seconds and
request ID even after cancellation. Older jobs retain their existing deadline
and omit `deleteGraceSeconds` when no duration was recorded.

Use **Angebot bearbeiten** in the list to change the name, visibility or
SaaS mode. Send `PATCH /v1/operator/offerings/{offering}` with the listing's
`version` as `expectedVersion` and at least one of `name`, `visibility` and
`saasMode`. The slug stays fixed. Each edit and activation advances the version.
An edit records old and new values for changed fields in `offering_events.changes`
alongside the staff issuer, subject and request ID. Existing instances keep
their revisions and values. To switch SaaS offerings, activate a compatible
revision on the destination and PATCH that offering with `saasMode: true`.
Core validates the destination, turns off the previous offering and enables
the new one in one transaction. Both versions advance and both audit rows
share the response's `X-Request-Id`. Concurrent switches serialize with
onboarding. Reload the list after a switch.

To stop without a replacement, first GET `/v1/operator/saas`, then PUT
`{"action":"disable"}` to that endpoint with its ETag in `If-Match`. This
also disables file fallback on unmanaged installations. Then PATCH the
offering with `saasMode: false`. Reactivating a plan without an active SaaS
offering deliberately resumes legacy installations for new onboardings.

| HTTP 409 code | Resolution |
| --- | --- |
| `offeringVersion` | Reload and review concurrent changes. |
| `saasPlanActive` | Deactivate the plan first or enable a replacement directly. |
| `saasPlan` | Activate a managed SaaS plan. |
| `saasPlanMismatch` | Activate a revision pinned to that plan. |
| `instanceSecrets` | Configure `instance_secrets` in config-serve. |
| `saasViewer` | Choose an offering with no database viewer in any revision, including drafts and older revisions. |

Creating or editing an offering, adding a revision and activating one need a named staff
identity. The shared service credential (`CLOUD_CONFIG_TOKEN_FILE`) can read
but gets 403 for these changes and for reveals, so every approval records the
staff issuer and subject; every activation also writes an `offering_events`
row with the staff issuer, subject and request ID, and logs the staff subject.
A revision may not change the kind, secrecy or type
of an ID used by an earlier revision (409). A SaaS-mode revision must pin the
active SaaS plan, and the config service needs `instance_secrets`; otherwise
activation answers 409. Switching the SaaS plan away from that pin is refused
the same way. Activating a SaaS-mode revision locks the SaaS control row, so an
onboarding running at the same time either completes before the activation or
waits for it and then creates the instance; each onboarding has exactly one
owner (the instance or the legacy installation job).

### Break-glass step-up

A reveal also needs a fresh multi-factor login. The panel always signs staff
in with `prompt=login` and `max_age=0`. It keeps the ID token of that login
in a separate sealed cookie for 10 minutes and forwards it as
`x-spitzli-step-up`. Core verifies the token against the issuer's keys. Its
audience and `azp` must be the operator client (a token without `azp` is
refused), `sub` the staff subject of the access token, `auth_time` at most
`step_up.max_age_seconds` old (default and ceiling 600) and `amr` must contain
one of `step_up.required_amr` (default `["mfa"]`). MFA cannot be waived:
`required_amr` must name at least one multi-factor method (`mfa`, `otp`, `hwk`,
`sms`, `fpt`, `face`, `iris`, `retina`, `vbm`), and Core refuses to start
otherwise. Missing claims fail closed with 403 and `"code": "reauthenticate"`.
The panel then offers **Erneut anmelden**, which returns to the instance after
the new login. If a login that just happened is refused again, or the IdP
returned no ID token or one larger than the panel can keep (about 5.6 KB,
stored in two sealed cookies), the panel names the cause instead of offering
another login. ZITADEL puts `auth_time` and `amr` only into ID tokens, not
into access tokens or UserInfo.

```yaml
operator_identity:
  # issuer, audience, client_id, userinfo_url, subjects as above
  step_up:
    max_age_seconds: 600  # 30 to 600
    required_amr: [mfa]   # MFA methods only; never empty
```

### Database viewer

The read-only database viewer (Tabularis, ADR 0010) is for operators and for
customers' own databases. It is never available for SaaS-mode offerings:
Core refuses a SaaS-mode revision with the `database-viewer` tool (400), the
database refuses it again (trigger and `operator_add_offering_revision`), and
grants, tickets and sessions check it at runtime.

An instance page whose offering has the tool shows **Datenbank-Viewer**.
Staff reach a customer database only after the customer organization allowed
operator access (owner or admin, in the Console) and after granting
themselves access with a reason and a fresh MFA login (step-up, like
break-glass reveals). A grant lasts at most eight hours; every request, its
reason and every opening appear in the customer's viewer log. **Datenbank
öffnen** needs a fresh MFA login again, fetches a one-time ticket (60
seconds) and navigates top-level to `https://<instance>.<views_domain>`; the
viewer never runs in a frame on this origin and never sees the panel's
cookie. Operator sessions end after one hour or with the grant. Withdrawing
operator access revokes every operator grant; a revocation of one grant by
the customer blocks that staff member until the customer lifts it. Open
sessions fail their next re-admission (at most 30 seconds). At start,
`config-serve` revokes the open grants of staff no longer listed in
`operator_identity.subjects` (offboarding).

```yaml
database_viewer:
  views_domain: views.example.eu   # wildcard DNS and TLS *.views.example.eu → viewer plugin
  token_file: /run/secrets/viewer-plugin-token   # api only: /internal/v1/viewer/* on CLOUD_VIEWER_LISTEN
```

### Paused instance deletion

After correcting the provider error, named staff can call
`POST /v1/operator/instances/{id}/resume` without a body to skip the hourly
retry delay. A 202 queues the existing delete job. Check
`GET /v1/operator/instances/{id}` for completion. A 409 means the delete
is no longer paused or cannot be resumed. The shared token cannot resume jobs.
The audit record in `instance_delete_resumes` links the response request ID
to the job, attempt, staff issuer and subject.

### Deployment checklist for migration 0070

1. Apply the migration and manually grant the config-service role access
   before enabling resume. A missing grant returns 503 to named staff.

   ```sql
   GRANT EXECUTE ON FUNCTION public.operator_resume_instance_delete(bigint,text)
     TO your_config_service_role;
   ```

2. Compare each Hetzner and Cloudflare plugin's `naming.prefix` with
   `SELECT prefix FROM public.instance_reserved_prefixes`. Migration 0070
   reserves the example value `spitzli-` installation-wide. Core does not
   read plugin configuration. Before provisioning or changing a prefix,
   register any additional matching prefix, including the trailing hyphen.
   For example, for `vendor-` run
   `INSERT INTO public.instance_reserved_prefixes VALUES ('vendor-') ON CONFLICT DO NOTHING`.
   Confirm `SELECT public.instance_slug_allowed('vendor-test')` returns false.
   Existing instances keep their slugs.

Both direct instance creation and new SaaS instance onboarding return 400
with field `reservedSlugPrefix` for a matching slug.

### Deployment checklist for migration 0073

Apply migration 0073 and grant the config-service role access before enabling
editing in the panel. A missing grant returns 503 to named staff.

```sql
GRANT EXECUTE ON FUNCTION public.operator_edit_offering(bigint,integer,text,text,boolean,boolean,text)
  TO your_config_service_role;
```

Existing grants survive the same-signature replacements of
`operator_list_offerings`, `operator_create_offering`,
`operator_activate_offering_revision`, `start_customer_setup`,
`provision_saas_onboarding` and `onboarding_saas_state`. Keep
`check_saas_revision(bigint,integer,boolean)` private. Verify the backfilled
`organization_onboardings.setup_instance` for started invitations before
switching offerings. Legacy installations have no instance owner.

### Database grants

Grant the config database role the operator catalog and views:

```sql
GRANT EXECUTE ON FUNCTION
  claim_maylily_window(), operator_list_offerings(), operator_create_offering(text,text,text,boolean,text),
  operator_edit_offering(bigint,integer,text,text,boolean,boolean,text),
  operator_add_offering_revision(bigint,jsonb,text),
  operator_activate_offering_revision(bigint,integer,text,boolean),
  operator_list_instances(text,text,bigint,bigint), operator_read_instance(bigint),
  operator_read_instance_viewer(bigint), operator_grant_instance_viewer(bigint,text,text,boolean),
  operator_revoke_instance_viewer(bigint,text), operator_instance_viewer_ticket(bigint,bytea,text,text),
  read_operator_iam(),operator_revoke_unlisted_viewer_grants(text,text[],text),
  operator_resume_instance_delete(bigint,text)
TO your_config_service_role;
```

Reveals run under two separate logins, in roles created by migration 62.
`spitzli_reveal` executes only the customer `reveal_instance_secret`; set its
login as `CLOUD_REVEAL_DSN` for `api`. `spitzli_operator_reveal` executes only
`operator_reveal_instance_secret`; set its login as
`CLOUD_OPERATOR_REVEAL_DSN` for `config-serve`. Neither the API role nor the
config role can run either function. Each process refuses to start with a
login that holds the other reveal role (or any other runtime role). Without
its DSN, the process answers reveals with 503.

```sql
CREATE ROLE spitzli_cloud_reveal LOGIN PASSWORD '...' IN ROLE spitzli_reveal;
CREATE ROLE spitzli_cloud_operator_reveal LOGIN PASSWORD '...' IN ROLE spitzli_operator_reveal;
```

A customer reveal keeps the transaction that authorized
`instances.secrets.reveal` open until the reveal committed. That transaction
holds the project's IAM policy locks, so a policy change revoking the
permission either commits first (the reveal is refused) or waits for the
reveal.

The operator instance views also list instances whose project no longer sits
in a workspace of their organization, flagged with `bound: false` and shown as
**Zuordnung unterbrochen**. Customers, runners and reveals cannot reach them.

The worker role keeps `claim_instance_job`, `finish_instance_job`,
`instance_job_entries`, `instance_job_secrets`, `instance_job_artifact`,
`store_instance_generated`, `mint_instance_job_token` and
`consume_instance_job_token` (migrations 63 and 64). None of the runtime
roles hold table privileges on the offering and instance tables; internal
helpers such as `write_instance_entries`, `enqueue_instance_job` and
`next_cloud_id` are not executable by them. `just test-instances` asserts
these grants.

Deferred: encrypting values to a public key held only by the reveal and
worker paths (HPKE), so the API process never holds the decryption key;
background re-encryption after a key rotation; per-organization instance
quotas; adding the instance address domain to the Public Suffix List; and
zeroizing plaintext buffers.

Run `just test-instances` for the API, tenant isolation and the Chromium
flows of the Console and the operator panel.

## Panel branding

Set [deployment branding](../console/README.md#deployment-branding) in the
operator JSON file to customize the panel and staff sign-in entry. Identity
settings under `/identity` control the hosted identity provider separately.


### Offering field labels

Each entry in `fields` and `generated` can include a customer-visible
`label` of 1–100 characters without control characters. For example, a
field with `id: sync` and `label: Automatisch synchronisieren` displays the
label and still submits the key `sync`. Existing revisions keep their IDs
as fallback text. Labels are public to customers who can read the offering.

Apply migration 0071 and upgrade processes that deserialize offering specs
before publishing labeled revisions. Older readers reject unknown keys.

Apply migration 0072 after 0071 for instance display names. The operator
list resolves the name from the instance revision in the authorized catalog.
The customer API returns it with the list and detail data. Both retain slugs
as identifiers.

## Stripe sandbox (optional)

Add this field to the **operator** configuration only. Place the Stripe service
in the same network namespace and keep the billing port off public ingress.

```json
{
  "stripePlugin": {
    "origin": "http://127.0.0.1:8099",
    "tokenFile": "/run/secrets/stripe-operator-token"
  }
}
```

Use a dedicated random 32-byte value encoded as 64 lowercase hex characters.
The regular file must be owned by the operator service user and private
(mode 0600 or 0400). Configure the same value as the plugin operator token.
Keep the Stripe API key in the plugin only.

Set the Connect redirect URI in Stripe and the plugin to the exact public
operator origin followed by its optional base path and
`/plugins/stripe/connect/oauth/callback`. For example, use
`https://console.example/operator/plugins/stripe/connect/oauth/callback`
when mounted under `/operator`. Exclude callback query strings from access
logs. The operator forwards the callback to the private plugin. Keep the
same plugin process running throughout the ten-minute authorization flow.

Under **Plugins → Stripe sandbox**, named staff can authorize or disconnect
the installation's Stripe test account and control Checkout and customer
portal availability. A revision conflict reloads the current settings.
Omit the field to remove the operator integration. This does not revoke
an existing grant. Disconnect through the panel first if that is intended.

When the plugin enables its catalog, this page lists test products and lets
authorized operators create a monthly EUR price including tax. Select direct
sale with hosted Checkout or Stripe Elements. Managed Payments (MoR) requires
hosted Checkout without Connect and is subject to Stripe eligibility. Creating
a product starts no subscription. If the result is uncertain, use **Retry this
request** to preserve the same details and idempotency key. Check the catalog
before starting any new request for that product.

**Edit configuration** reads the current sandbox configuration and validates
its field list against the private `/billing/describe` response. The JSON form
replaces `/billing/configuration` in full. Keep the revision unchanged, select
the matching server-side alias under `credentials`, and confirm the update.
Never paste keys or file paths. Configure key files, database, network and
TLS bindings at deployment. An active OAuth connection must be disconnected
before changing accounts. To change terms, publish another offer revision.
After a conflict, review the latest saved data before editing again.

## Billing operator

Open **Plugins → Billing** (`/plugins/billing/manage`). The page uses Core's
operator gateway. Named staff can read the policy and replace it with a
fresh MFA login and the displayed revision. The gateway needs its local
Billing address, installation ID and separate service credential. No billing
credential is passed to the browser or stored in the operator UI.

Enable the policy, set the provisioned installation ID, and allow `describe`
to discover the action schemas. Only operations allowed by the policy and
reported by the plugin appear. Allow `snapshot` for current billing revisions
and the settings template. Choose an action, load its schema and edit the
request JSON. Writes require explicit confirmation. Preserve the operation
ID and payload across retries and check the audit history after timeouts.
Private Checkout and Portal links are never displayed by this editor.
Use a trusted checkout client to consume the session directly.

### Operator plugin localization

Stripe, Billing and the plugin list use English
when neither a locale cookie, a supported browser language nor branding
selects a language. The rest of the console keeps its existing locale policy.
Use English gettext literals for Stripe and Billing copy and keep provider data unchanged.
Run `python3 apps/operator/locale/compile.py` with GNU gettext including
TypeScript support. Translate new strings in `apps/operator/locale/de.po`
and rerun until msgfmt and msgcmp pass. The generated TypeScript catalog
is compiled from the MO file and bundled into the operator.

## Declarative installation management

When Core advertises `controlPlane: true` in the operator plugin list,
the panel reads the approved installation catalog using the signed-in staff
identity. Open **Plugins**, then select an installation. The route is
`/plugins/control/<decimal installation ID>` relative to the operator mount.
An unconfigured gateway leaves the existing extension and product pages
available. These controls are absent from the customer Console. Project tools
continue to require their own project approval.

* Install an available release. Installation starts disabled. A disabled
  installation supports configuration, dependency binding, release changes
  and retirement. Every secret slot requires an approved server-side alias.
  Review the replacement settings on upgrade. Rebind dependencies and grant
  only the permissions needed by the selected release before activation.
* Active installations expose the actions covered by current grants. Read
  and write actions require an explicit submission. Writes also require
  confirmation. A diagnostics request checks availability and dependencies.
  The gateway handles authorization and validates every submitted payload.
* All lifecycle changes require a fresh MFA proof. The panel checks CSRF,
  origin, current revision and release digest. An ambiguous response displays
  the operation ID. Check the original operation before considering a retry.
  The same ID and exact original request are required to retry a write.
* Configuration and action forms support strings, booleans, enums, numbers
  and structured JSON inputs. IDs must be strings. Optional blank inputs
  are omitted. Maps, arrays and composite schemas use a JSON textarea.
  Top-level inputs must declare properties. Use a separate secret slot for
  credentials. The host does not display raw private errors or load a
  plugin-supplied script. See the [declarative UI contract](../../contracts/spitzli/plugin/ui/v1/README.md).

### Private Node 24 and Bun client

The server-side module `apps/operator/plugin-client.ts` exports
`operatorClient({origin, accessToken, stepUp})`, `operationId()` and command
types. Methods are `catalog()`, `openapi()` and `execute(id, command)`.
The catalog supplies the action names, JSON Schemas and release pins.
The client sends a step-up token only for lifecycle and configuration writes.
Keep it on trusted machines. Do not bundle this client into a public app.

The CLI accepts the same origin and credentials via
`SPITZLI_OPERATOR_ORIGIN`, `SPITZLI_OPERATOR_TOKEN_FILE` and
`SPITZLI_OPERATOR_STEP_UP_FILE`. Use a private HTTPS origin or an HTTP
loopback origin. Both files must be owned by the current user, with mode
0400 or 0600. The CLI never takes secrets as command-line arguments.
Run from the checkout using Bun or Node 24.

```sh
bun apps/operator/plugin-cli.ts catalog
node apps/operator/plugin-cli.ts describe 123
node apps/operator/plugin-cli.ts operation-id
bun apps/operator/plugin-cli.ts diagnostics 123 < diagnostics.json
node apps/operator/plugin-cli.ts configure 123 --confirm < change.json
```

A request file contains the JSON body without the method name. For example,
after reading the catalog, replace the example revision, operation ID and
field names with the approved values:

```json
{
  "operationId": "c0a6087dfe8343a4b91bf70dda3de786",
  "revision": 4,
  "settings": {"days": 7},
  "secrets": {"archive": "archive-eu"}
}
```

Use a new ID for every distinct operation. The CLI requires `--confirm`
for lifecycle changes and writes. It does not retry automatically.
Output is private operator data. Store it only in authorized locations.

Run `bun test apps/operator/plugin-control.test.ts` to check the UI, CLI
and SDK against local fixtures. The `tests/plugin_control_ui.ts` script
additionally requires the disposable Core gateway integration fixture.

### Plugin pages and settings

The [UI release contract](../console/README.md#account-and-operator-pages)
separates operator and customer page approvals. Native registrations in
native-panels.ts provide the operator route, localized navigation, inventory
and status for ZITADEL, Billing and Stripe. OAuth callbacks are never offered
as pages. The organization panel registry checks the current owner role before
displaying or calling customer billing. Native writes keep the existing CSRF,
origin, revision and step-up requirements.

GET /plugins/pages.json is relative to the operator mount. The native list
contains trusted links and items contains approved UI-only contributions.
The settings service remains the authenticated Core API at
GET and PUT /v1/operator/plugins/{namespace}/{instance}. Use the exact ETag
returned on read as If-Match for updates. UI-only releases cannot select a
native handler or write settings through their display context.

### Infrastructure settings

Enable providerSettings only on deployments with the private settings directory
and startup renderer. Each configured service in managedServices has an inline
form under /plugins/{provider}/settings, relative to the Operator mount. The
provider IDs are hetzner, cloudflare and dedicated-vm. GET the same route with
the .json suffix for the active values, desired settings, revision and pending
state. Use the same staff session, exact Origin, response ETag as If-Match and
X-CSRF-Token from the GET response for a JSON PUT. Submit the settings object
alone. A stale revision returns 412. A deployment baseline change invalidates
the stored override. Review it and use the explicit defaults action.

Every request checks current named staff status. Installation settings are
single-writer and tied to the same deployment baseline. New values are picked
up by the init container during a management pod rollout. A save never restarts
a running service. Hetzner accepts approved OS images and supported European
locations, Cloudflare retains instance addressing, and the runner retains
the pinned K3s and Helm downloads. Token files, network bindings, firewall
and DNS zone ownership remain deployment-managed.

### Hetzner server type suggestions

GET /plugins/hetzner/server-types.json is relative to the Operator mount. The
route uses the same named-staff check as the settings form, with a new access
decision on every request. The server reads the deployment's Hetzner API key
and requests the paginated /v1/server_types catalog. Only server names,
architecture, CPU, memory, disk and location metadata reach the form. Results
are shared within one installation for 60 seconds. A failed request allows
manual entry and does not replace the saved type.

Every advertised architecture is included. Locations without capacity and
deprecated offers stay visible with a status label. Availability is an
indicator and does not reserve capacity. Both existing and new profiles can
be searched by type or architecture. An optional runnerArchitectures array in
operator.json, for example ["x86","arm"], enables installation-specific
warnings. Omit it when the runner makes no architecture declaration. The
warning never filters the catalog. See the [Hetzner API changelog](https://docs.hetzner.cloud/changelog).

Use **Add profile** on the Hetzner settings page to add one or more VM
profiles before saving. Each row has its own server type search, location
and approved image. A valid unique name can be selected as the default in
the same save. **Remove draft** only discards an unsaved row. Names use
lowercase letters, digits and internal hyphens, with a 63-character limit.
The existing 32-profile limit applies across all rows. Without JavaScript
the optional single-profile form remains available. Saving writes the
configuration for the next management rollout and does not provision a VM.

### Live Cloudflare settings

Enable cloudflareLive together with providerSettings and a compatible
Cloudflare DNS binary. Use /plugins/cloudflare/settings on the Operator
mount. Credentials are write-only. Leave the field blank to keep the current
credential or select the deployment token to return to the original binding.
The active state never returns a token or a file path.

All routes require an authenticated named staff member. For JSON mutations
use the exact Origin, credentials and X-CSRF-Token from the settings GET.
Use If-Match from the GET on writes. These operator routes are relative to the
mount and respond with private, non-cacheable results.

| Method | Route | Request |
| --- | --- | --- |
| GET | /plugins/cloudflare/settings.json | Read current settings, ETag and CSRF header |
| POST | /plugins/cloudflare/zones.json | List accessible zones with an optional replacement token |
| POST | /plugins/cloudflare/test.json | Test zone, suffix and optional token without changing DNS |
| PUT | /plugins/cloudflare/settings.json | Apply zone, suffix, features and optional token, or reset with {"reset":true} |

Use a zone ID for zone, a fully qualified domain for suffix and an array
for features. Address management is required for the instance lifecycle.
Optional features are proxy, records and tunnel. Supply token or
useDeploymentToken=true, never both. The read-only test checks access to
the selected active zone and the DNS record list. It cannot certify edit
rights. Cloudflare must grant the required permissions separately.

To change the address domain, migrate or retire active instances first and
update active Dedicated VM offerings to use the intended address_domain.
Quiesce provisioning while coordinating this change. A provider update does
not edit an offering or move records. A mismatched active offering or an
undeleted instance blocks changing the DNS target. An ordinary token rotation
or feature edit keeps the target and does not require migrating instances.

### Live compute, sandbox payments and discovery

The operator page at /plugins displays a searchable release directory alongside
native integrations and the Core-approved installations. The directory
contains documentation and links. Its search is local. Repository presence
alone never installs code or assigns permissions. Use the actual installed
controls for approved instances. Links and runtime state come from the same
validated installation catalog.

With computeLive enabled, Hetzner and Dedicated VM settings take effect on new
requests. The existing settings.json GET and PUT routes keep their scoped
operator authentication, CSRF, exact Origin and revision checks. POST to the
same JSON route for a non-persisting probe, with the same headers as PUT.
Use {"rollback":true} or {"reset":true} as a PUT body to restore the previous
binding or the deployment defaults. The provider rechecks access before
applying the selected revision. Cloudflare also supports the rollback action
on its settings route. Revisions increase on rollback. A backup of the
configuration directory is useful only with its corresponding encryption keys.

The Hetzner token is write-only. An empty credential keeps the existing binding.
The deployment firewall must be accessible to a replacement credential.
The server catalog uses the active token. New server image names are restricted
to approved deployment images. K3s channels and Helm versions are validated.
Changed Helm releases require the SHA-256 from the official release endpoint.
Changes to installation tools affect fresh installations only. Neither saving
nor checking settings provisions a machine.

The Stripe setup and rotation page and its /plugins/stripe/settings.json
endpoint are sandbox-only. Read the current ETag and X-CSRF-Token from the
authenticated GET. POST tests a key and PUT applies a profile. No credential
is returned to the browser. Actual Stripe Connect requires consent, a separate
signed webhook, Billing configuration and a matching grant. Billing policy
changes still require a fresh MFA proof.

The live store in live-store.ts is shared by the four native integrations.
Use one dedicated provider volume, path, validator and encryption context
per installation. Runtime documents have owner-only permissions on tmpfs.
Only the management process receives the persistent encryption key.
The previous binding is retained in the encrypted file for one-step recovery.
The unprivileged provider receives only its own current document.
