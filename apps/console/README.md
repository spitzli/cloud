# Spitzli Cloud Console

This browser service offers GitHub repository verification and an authenticated
build view for the Core. It uses the configured OIDC identity provider for
sign-in. Core checks live app permissions on each request. The Console stores
its OIDC session in an authenticated, encrypted, host-only cookie. Session
cookies expire with the access token and have a maximum lifetime of one hour.

Run the service behind an HTTPS reverse proxy. Keep the listener on loopback.
Provide a JSON configuration file with the exact Console, Core and OIDC
origins, a public OIDC client, the requested scopes and a private file
containing a 32-byte random key encoded as 64 lowercase hexadecimal characters.

```json
{
  "origin": "https://console.example.com",
  "coreOrigin": "http://127.0.0.1:8080",
  "issuer": "https://auth.example.com",
  "clientId": "console-public-client",
  "scopes": "openid urn:zitadel:iam:org:project:id:123:aud",
  "sessionKeyFile": "/run/secrets/console-session.key",
  "bind": "127.0.0.1",
  "port": 3000
}
```

Set the OIDC client's exact callback to `https://console.example.com/api/auth/callback`
and configure authorization code with S256 PKCE. The issued JWT access token
must contain the API audience configured in Core. Give the Console service
user ownership of the session key file with mode `0600`. Keep OAuth callback
query strings and cookies out of reverse-proxy and request logs.

```sh
bun apps/console/server.ts /etc/spitzli/console.json
```

## Project tools

Signed-in users open `/projects/{project}/tools`. The Console lists the
extension contributions that Core returns from
`GET /v1/projects/{project_id}/extensions`. Core lists a tool only when the
caller could invoke it in that project. **Abfragen** sends the extension's
REST read with the user's session and shows the fields of the response.
Each listing, tool page and call is authorized again in Core. An
unavailable or revoked tool answers 404. The Console renders declarative
contributions only and never loads plugin code.

## Public API reference

The [public API reference](https://docs.spitzli.cloud/api-reference) is
maintained in [spitzli/docs](https://github.com/spitzli/docs).
The Console keeps redirects for `/docs` and `/docs/openapi.json`.

## Customer registration

Run `just demo-console` from the repository root to try the full registration
flow with a local Core, Zitadel and a Mailpit inbox. The command prints both
browser URLs. Use a test address such as `lea@example.test`, enter the code from
the inbox and open the personal workspace. The demo discards its data when it
stops. Build the local Login V2 image first if the command reports it missing.

Add the following `accounts` section to the Console JSON file. Use the
immutable Zitadel ID of `Cloud` and a dedicated public account client with
JWT access tokens, S256 PKCE and the exact callback
`https://console.example.com/api/account/callback`.

```json
{
  "accounts": {
    "clientId": "ACCOUNT_CLIENT_ID",
    "scopes": "openid email urn:zitadel:iam:user:resourceowner urn:zitadel:iam:org:project:id:ACCOUNT_RESOURCE_ID:aud",
    "registrationOrganization": "CLOUD_ORG_ID"
  }
}
```

`/register` opens the branded hosted sign-up in that organization.
`/account/sign-in` lets the provider resolve the existing user's organization.
Verified customers and explicitly allowed Staff can use the same sign-in
page. Keep the top-level API client's `scopes` free of a fixed organization
so both can open apps from the Console. Verify the Cloud and Staff profiles
in Core before enabling both.
Enable the `accounts` profile in Core's YAML
and verify mail delivery and the return to Console before exposing sign-up.

## GitHub repository verification

In the Core profile that already defines `github_webhook` and
`github_reporting` on an app, configure the GitHub App user OAuth client.
Mount its client secret in a file owned by the Core API user with mode `0600`.

```yaml
github_console:
  console_origin: https://console.example.com
  client_id: IvExampleGitHubAppClient
  client_secret_file: /run/secrets/github-console-client-secret
```

Apply Core migration 0017 before restarting the Core. Register
`https://console.example.com/api/github/callback` on the GitHub App after
deploying and verifying the Console route. Open the Console with the exact
project and app IDs. A deployer can verify that the signed-in GitHub account
can access the configured App installation and repository. The Console
records a point-in-time proof for that repository. The operator's existing
source mapping governs which pushes can start builds.

Set `github_reporting.details_url` to
`https://console.example.com/projects/{project}/apps/{app}/builds/{build}`
to link build results from GitHub after Console sign-in. Callers need
`apps.read` in the project for the build view. Build logs retain their
separate permission.

Run `bun test apps/console/server.test.ts` for the Console flow and
`just test-api` for database and permission coverage.
