# Spitzli Cloud operator panel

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

Run the panel behind an HTTPS reverse proxy on its own origin. Keep the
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

## Identity settings

Open `/identity` to manage a configured Zitadel installation. The page
lists the available instance and organization settings. It edits signup,
password, lockout, domain, MFA and session policies, links, feature flags,
standard organization and language, branding colors, notification text,
Login V2 translations, token lifetimes, code generators and SMTP sender
details. Existing external login providers can be assigned to login
policies. Organization policy overrides can be reset where Zitadel offers
that operation.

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

## Offerings and instances

`/offerings` lists offerings with visibility, SaaS mode and revisions. Staff
create offerings, add a revision by pasting or uploading a YAML or JSON
specification and approve and activate a revision. Core's validation error
is shown next to the submitted text. `/instances` lists instances across
organizations with state, offering and organization filters.
`/instances/{id}` shows status, non-secret values, secret status and the
secret event trail. A secret whose field policy is `reveal_with_reason` can
be shown once a reason is entered; the customer sees the reason and the staff
identity in the instance's secret log.

Grant the config database role the operator functions:

```sql
GRANT EXECUTE ON FUNCTION
  operator_list_offerings(), operator_create_offering(text,text,text,boolean,text),
  operator_add_offering_revision(bigint,jsonb,text), operator_activate_offering_revision(bigint,integer,text),
  operator_reveal_instance_secret(bigint,text,text,text),
  operator_list_instances(text,text,bigint,bigint), operator_read_instance(bigint)
TO your_config_service_role;
```

Run `just test-instances` for the API, tenant isolation and the Chromium
flows of the Console and the operator panel.
