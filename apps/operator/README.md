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
