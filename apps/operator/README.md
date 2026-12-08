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
OIDC profile in [Core](../../docs/operations.md#installation-configuration).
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

## Operator API reference

Open `/docs` on the operator panel. Both the Scalar page and
`/docs/openapi.json` require a Staff session that the private operator API
still accepts. The reference covers installation and plugin configuration.
The panel serves Scalar locally from the pinned dependencies installed by
`bun install --frozen-lockfile`. Use the private config-serve listener for
requests to the documented endpoints.
