# Spitzli Cloud Login

The hosted login applies the Spitzli Cloud branding to ZITADEL Login V2.
The build script checks out the ZITADEL release used by the hosted identity
service, applies the UI patch, adds the Figma assets, and builds the standalone
image.

## Build

With Node.js, pnpm, Git, and Docker available at the repository root:

```sh
./apps/login/build.sh spitzli.local/identity/zitadel-login:v4.21.0-spitzli.13
```

## Run

Deploy the resulting image as the Login V2 service and route
`/ui/v2/login/*` to it. The public OIDC endpoints stay on the ZITADEL API.
Configure `ZITADEL_API_URL` and mount an `IAM_LOGIN_CLIENT` credential through
`ZITADEL_SERVICE_USER_TOKEN_FILE`. If routing to the API through an internal
hostname, apply the upstream host-header configuration for that topology.
Set the Login V2 base URI on a test application to the public
`/ui/v2/login/` URL before rolling it out.

[ZITADEL proxy and Login V2 configuration](https://zitadel.com/docs/guides/integrate/login-ui/login-app)

## MCP consent pilot

Use a dedicated MCP project with exactly one OAuth application. Configure its
Login V2 base URI on the branded login origin and enable authorization
code with S256 PKCE as its only grant. Register its exact redirect URI.
The proxy must set the trusted ZITADEL instance and public host headers.
Set the following runtime settings on the login application.

| Setting | Meaning |
|---|---|
| `SPITZLI_MCP_CONSENT_ORIGIN` | Exact public login origin, for example `https://auth.spitzli.cloud`. |
| `SPITZLI_MCP_CONSENT_REQUIRED` | Set to `true` for the pilot deployment so readiness fails when the consent settings are missing. |
| `SPITZLI_MCP_CONSENT_CLIENT_ID` | Registered MCP application's OAuth client ID. |
| `SPITZLI_MCP_CONSENT_AUDIENCE` | Dedicated MCP project ID. |
| `SPITZLI_MCP_CONSENT_CLIENT_NAME` | Display name of the registered client. Defaults to `Spitzli MCP`. |
| `SPITZLI_MCP_CONSENT_STORE_URL_FILE` | Mount a private file with the shared Dragonfly connection URL. Use TLS and a dedicated account for remote access. |
| `SPITZLI_MCP_DELEGATION_CORE_URL` | Exact private Core origin used by the consent and token bridges. |
| `SPITZLI_MCP_DELEGATION_ISSUER` | Canonical public Zitadel issuer origin, identical to the Core issuer. |
| `SPITZLI_MCP_DELEGATION_LOGIN_SECRET_FILE` | Private credential file for project selection and grant registration. |
| `SPITZLI_MCP_DELEGATION_TOKEN_SECRET_FILE` | Separate private credential file for token binding. |
| `ZITADEL_SESSION_COOKIE_SECRET` | Private signing secret shared by the login replicas. |

Use the pilot scopes `openid`,
`urn:zitadel:iam:org:project:role:apps.read`, and the project audience scope.
Map the approved app role to the `apps.read` access-token scope using the
issuer's policy for this client. The Core still enforces the user's live
IAM grants. The consent screen appears on the login origin after
authentication. It lists the signed-in account, client and read permission,
and requires explicit project selection. Consent is required for each
authorization. Both login replicas
use the same Dragonfly store to claim one decision before finalizing it in
Zitadel. Keep decision keys for the 15-minute authorization window with
eviction disabled. If the store is unavailable, the login does not finalize
the decision. The Console can remain undeployed for this flow.

On the public issuer, route the existing `/oauth/v2/token` path to
`/ui/v2/login/mcp-token` in the login app. Keep the issuer URL and discovery
metadata unchanged. The token bridge forwards other clients to Zitadel. For
the MCP client it expects authorization code with PKCE and binds the exact
returned access token to the approved Core grant. Core rejects MCP
credentials without that binding. Keep the bridge endpoints private on
the Core side. Disable refresh and alternate grants for this MCP client.

To run the browser test with a standalone build, set
`SPITZLI_MCP_LOGIN_SERVER` to its absolute
`.next/standalone/apps/login/server.js` path and run `just test-zitadel`.
Copy the branded public assets into the standalone app directory as in
`build.sh`. The test uses disposable ZITADEL v4.21.0 and Dragonfly, two
login replicas, a local PKCE client and the production base path.
Set `SPITZLI_BRANDED_MCP_SCREENSHOT`
to save the consent screen from the test.

## Design

The Figma split layout applies across the ZITADEL login screens. The form
scales on wide displays, and the brand panel becomes a compact header on
narrow screens. The login follows the system colour scheme. It also uses the
first supported browser language by default. The desktop hub
and both password recovery illustrations use SVG animations based on the
Figma Motion keyframes. The sign-in, registration and recovery flows use
ZITADEL's existing actions and follow the instance's settings.

[Spitzli Cloud authentication screens](https://www.figma.com/design/8XTLjRJsGG2KhIGbWvJiOa/Spitzli-Cloud--Copy-?node-id=143-2)
