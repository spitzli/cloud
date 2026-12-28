# Spitzli Cloud Console

The Console and operator share a SvelteKit page shell under `apps/console/shell`.
The Bun servers authorize requests, then render the shell using Svelte SSR
and the existing controller-generated page bodies. Run
`bun run --cwd apps/console/shell generate` after editing the route and
`bun run --cwd apps/console/shell build` to check SSR parity. The interactive
development lab lives in `apps/console/ui` and uses `spitzli ui dev`.

This browser service offers GitHub repository verification and an authenticated
build view for the Core. It uses the configured OIDC identity provider for
sign-in. Core checks live app permissions on each request. The Console stores
its OIDC session in an authenticated, encrypted, host-only cookie. Session
cookies expire with the access token and have a maximum lifetime of one hour.

Run the service behind an HTTPS reverse proxy. Keep the listener on loopback.
Provide a JSON configuration file with the exact Console and Core origins,
the exact OIDC issuer URL, a public OIDC client, the requested scopes and a private file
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
An issuer URL can include a realm path, for example
`https://auth.example.com/realms/customers`. Discovery must declare the exact
issuer and keep the authorization and token endpoints on its origin.

```sh
bun apps/console/server.ts /etc/spitzli/console.json
```

Core limits requests per client address. The Console forwards the address of
its TCP peer. Behind a reverse proxy that peer is always loopback, so all users
share one limit. Configure the proxy to overwrite `X-Real-IP` with the client
address, then set `"trustProxyIp": true`. Never enable it while the proxy passes
a client-supplied `X-Real-IP` through; clients could then evade the limit.

## Account settings

`/account/settings` saves appearance and language for one year in the host's
`spitzli-theme` and `spitzli-locale` cookies. Language selection currently
only stores the preference. Include `profile` and `email` in the OIDC scopes
to show the name and email from ZITADEL UserInfo. Profile and security links
use the issuer's Console and Login V2 routes.

## Project tools

Signed-in users open `/projects/{project}/tools`. The Console lists the
extension contributions that Core returns from
`GET /v1/projects/{project_id}/extensions`. Core lists a tool only when the
caller could invoke it in that project. A project tool declares
a versioned `view` in its [extension manifest](../../examples/m5-project-status/manifest.yml).
A view names up to 16 scalar Protobuf JSON response fields and an action
label. Core validates the view against the approved release's response
descriptor. The Console renders its labels and values as text with native
controls.

**Abfragen** pins the read to the manifest digest shown when the tool was
opened. Core checks authorization before the provider call and again
before releasing the pinned result. A revoked tool answers 404 in the
Console and a stale page asks the user to reload. Pending browser reads
are aborted on navigation. Core's request ID correlates the Console and
provider logs without recording results.

Run `just test-config` for the Chromium and Core permission checks. Run
`just test-extension-sdk` for in-flight revocation, provider drain and the
browser release rollback.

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

Configure `accounts.clientId` and `accounts.scopes` for a dedicated public
account client with JWT access tokens, S256 PKCE and the exact callback
`https://console.example.com/api/account/callback`.
Include `openid` and `email` in the scopes to enable account sign-in.

For Zitadel self-service sign-up, set `registrationOrganization` to the
immutable organization ID of `Cloud`:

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

For another OIDC provider, leave out `registrationOrganization`. This enables
sign-in for existing accounts. To opt in to registration, set `registration`
to an object with optional supplemental `scopes` and `prompt`. The Console sends
`prompt=create` by default. Set `prompt` to `false` if your provider selects its
sign-up flow through the configured scopes instead. For example:

```json
{
  "accounts": {
    "clientId": "ACCOUNT_CLIENT_ID",
    "scopes": "openid email profile",
    "registration": { "scopes": "onboarding:new", "prompt": false }
  }
}
```

The provider must support the configured sign-up flow and scopes. Set
`registration` to `false` to disable sign-up even when a legacy Zitadel
organization ID is configured. Enable the account profile and the trusted
registration policy in Core before exposing sign-up. Verify mail delivery and
the return to Console with the selected provider.

On an organization-only Core, an account the operator invited from the
operator panel joins its new organization as owner on its first sign-in
(only while `GET /v1/account/customer-setup` reports `invited`). A refused
join, or a timeout or transport error on that read or the join, is logged and
the sign-in continues with the workspace list.
`/account` then offers **Einrichtung starten** to the organization's owners
and admins (the setup status reports the caller's `role`; other members see
why instead of the button), which orders the setup once
and opens the organization's instances; when Core refuses it (no active SaaS
plan, an active plan that does not fit, the account no longer owns the
organization, the invited slug is no longer free, the previous instance is
still being deleted) the page says why. When the setup status cannot be read,
the account page still opens without the setup section.
Accounts without an invitation and without an organization are refused with
403.

## Organization instances

`/account/organizations/{org}/instances` lists the organization's instances.
Owners and admins create an instance from an active catalog offering; the form
is built from the offering specification and carries its revision, so Core
answers 412 when the offering changed meanwhile. Secret fields are write-only.
Mutations return only a receipt (ID, state, generation); the Console reloads
the instance afterwards. The detail page
`/account/organizations/{org}/instances/{instance}` shows status, generation
and progress and reloads itself while the instance is provisioning,
reconciling or deleting. Owners and admins change editable values, reveal a
secret if its field policy allows it (`org_admin_once` shows the value once)
and regenerate generated values. The secret log lists every write, reveal and
regeneration, including operator reveals with their reason. Deletion requires
the instance's short name. The dialog shows the grace period from the
instance's offering revision or the installation default (normally 24 hours).
Owners and admins can cancel until the displayed UTC deadline. Immediate
deletion has no cancellation window. The Console displays the offering's optional field labels and
uses the field ID when the revision has no label. Submissions always use IDs. Other tools are listed as not yet available.

Instances of a customer-run offering with the `database-viewer` tool show
**Datenbank-Viewer** (ADR 0010; never for SaaS-mode offerings). Members with
`instances.viewer.open` (Admin/Owner roles, `project.admin`) open it read-only:
the Console asks Core for a one-time ticket (60 seconds) and navigates
top-level to `https://<instance>.<views_domain>`, the viewer plugin's own
origin; Console cookies never reach it. A viewer session ends after one hour
at the latest; Core re-checks membership and IAM every 30 seconds, but does
not see a Console logout. Owners and admins allow or withdraw operator access
(operator grants last at most eight hours) and revoke grants. A revocation by
an owner or admin blocks that member or operator until an owner or admin
lifts the block (**Sperre aufheben**). The viewer log shows every approval,
grant request, revocation, lifted block and opening, with the operator's
reason, in pages of 50 (`GET .../viewer/events?after=`).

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

## UI-only plugins

The `project_tools` slot accepts host-rendered links and independently built
plugin pages. Build the bundled example and calculate its manifest checksum:

```sh
bun examples/ui-only-plugin/build.ts /etc/spitzli/plugins/release-checklist
sha256sum /etc/spitzli/plugins/release-checklist/manifest.json
```

Set `uiPlugins` in the Console JSON file. Project IDs in this setting are
explicit deployment approvals for this release. The reader also needs current
`apps.read` in Core.

```json
{
  "origin": "https://plugins.example.net",
  "releases": [
    {
      "manifest": "plugins/release-checklist/manifest.json",
      "sha256": "<the approved manifest checksum>",
      "projects": ["123456789"]
    }
  ]
}
```

Use a dedicated registrable site for the plugin host, separate from the
Console and authentication cookies. Put the plugin host behind its own HTTPS
reverse proxy. Preserve the request's public host when proxying to
`127.0.0.1:8098`. The plugin host configuration contains the Console origin,
its local listen port, and the same `uiPlugins` object, with paths resolved
relative to that configuration file.

```sh
bun apps/console/plugin-host.ts /etc/spitzli/plugin-host.json
```

The `@spitzli/ui` builder packages a single HTML document. Release approval
pins both the manifest and the document. The loader requires the exact
approved library version, document structure and stylesheet. The sandbox
isolates each document from the Console and from other frames' storage.
Assets contain public static code. Leave out project data and credentials.
The Console rechecks access and the release digest before sending the
authorized project context through the plugin's private MessagePort.

Change rollout configuration and reload both processes to approve, update or
remove a UI-only release. The wider manifest, lifecycle/configuration and
event delivery definitions live under `contracts/spitzli/plugin`. The running
Console supports the strict UI-only manifest profile and its project slot.

## Multiple extension releases

Core accepts an `extensions` list of approved manifest/descriptor/provider
configurations. Configure the same catalog on each API replica. It validates
namespace and MCP-name collisions before binding a listener. PostgreSQL
continues to decide which revisions, providers and grants are enabled.

The operator panel lists configured approved instances at `/plugins`.
Settings are addressed by namespace and instance, with an ETag that also pins
the manifest digest. Keep a previous catalog available for deployment rollback.
During a rolling change, a page pinned to another release asks the user to
reload. Retirement of the previous revision fails closed across replicas.

## Deployment branding

The Console and operator both accept this optional top-level setting in
their respective JSON files. Use the same values for both services and
restart them after editing the files.

```json
{
  "branding": {
    "productName": "Example Cloud",
    "accentSuffix": "Cloud",
    "defaultLocale": "de",
    "light": { "primary": "#19395c", "onPrimary": "#ffffff", "accent": "#204c78" },
    "dark": { "primary": "#abcdfa", "onPrimary": "#102134", "accent": "#abcdfa" }
  }
}
```

The Console and operator panel support German (`de`) and English (`en`).
The `spitzli-locale` cookie selects the language for each request. When it
is missing, invalid or set to `auto`, the panels use the browser’s highest
priority supported language from `Accept-Language`. If none matches, they use
`branding.defaultLocale` (optional, `de` or `en`), then German. Dates stay in UTC.
This preference does not change the hosted sign-in page or provider content.

The product name (1–64 characters) replaces the default mark and wordmark
with text. The optional suffix must end the name and gets the accent color.
For an image wordmark, set `branding.logo` to a PNG data URL
(`data:image/png;base64,...`, at most 131072 characters including the prefix).
Optionally supply `branding.darkLogo` in the same format. Both are served
in the stylesheet without network requests to another origin. The product
name remains the accessible label. Without a dark variant both modes use
the same image. Omit branding to use the bundled Cloud logo.

The browser's color preference selects the palette. Each palette accepts
six-digit hex colors for `canvas`, `background`, `surface`, `border`, `text`,
`muted`, `primary`, `onPrimary`, `accent`, `selection`, `sidebarBackground`
and `sidebarText`. The sidebar uses the inverse logo in both modes. Keep
the sidebar colors identical in both palettes for a consistent navigation
area. Leave the content colors unset for a white canvas and cards in light
mode and neutral gray surfaces in dark mode. Set `branding.colorScheme` to
`"light"` to keep these panels light even on a dark desktop. Omit it or use
`"system"` to follow the browser. Verify at least 4.5:1 for text against each
surface, including primary buttons and selected navigation items.
The deployment theme does not change offering names (`spec.branding.display_name`)
or the separately managed hosted login.

Bun embeds the UI assets when bundling from the repository root. Serve
`/console.css` on the same origin as the app and preserve the HTML response's
Content Security Policy. The stylesheet includes local fonts and illustrations.

Use the same PNG format for `favicon` and optional `darkFavicon`. On the
operator server, `docsLogo` and optional `darkDocsLogo` set the logo above
the private API reference. A dark variant requires its default counterpart.

Forms use native disclosures or ordinary routes without JavaScript. With
JavaScript enabled, the existing same-origin `/copy.js` asset enhances
editing and creation into side sheets, and destructive actions into
confirmation dialogs. Detail URLs and POST targets stay unchanged.

### Cached browser icons

Both panels serve configured favicons under `/account/favicon-*.png` with
a content hash, ETag and one-year immutable cache. Keep GET and HEAD for
that prefix and `/console.css` available at the same origin. Only the URL
is included in HTML. Use a small square PNG, typically 32×32.

### Instance display names

Apply migration 0072 before starting the updated API. Customer instance list
and detail responses include `offeringName` alongside the unchanged `offering`
slug. This uses the instance revision's `branding.display_name` when present
and otherwise the offering name, even for invitation-only offerings.

### Account and operator pages

The same UI release manifest supports `operator_pages` and `account_pages`.
The [UI SDK](../../packages/ui/README.md) provides the panel handshake. The
manifest title is English. Use `translations.de` for the German label. The
host shows the plugin ID beside the title. External links first open a local
page showing the destination host.

A release needs a pinned manifest and explicit slot approvals in `uiPlugins`.
An account slot is installation-wide for authorized customer accounts. It
does not identify a tenant or grant any organization role. Project allowlists
remain separate. Use the existing owner-checked organization contribution for
billing data. Only the native host can register writable handlers.

| Surface | Catalog | Page |
| --- | --- | --- |
| Operator, relative to its mount | GET /plugins/pages.json | /plugins/ui/{plugin}/{id} |
| Account | GET /account/plugins/pages.json | /account/plugins/ui/{plugin}/{id} |

Catalogs are private, uncached and require a current Core decision. Navigation
uses only installed labels and the corresponding signed-in session. Each page
and its context check permission again. The context request also requires a
same-origin browser request and the approved release digest. A personal
settings cookie cannot open account pages or read that catalog. After sign-in
only exact approved routes are resumed. Unregistered and revoked contributions
are unavailable.

The sandbox receives the scope, locale, plugin and contribution ID. It has no
Core token, account ID, workspace selector, CSRF token or generic HTTP bridge.
Serve its self-contained document on a separate hostname through plugin-host.ts.
Serve the host bridge at /account/plugins/bridge.js or the mounted operator
/plugins/bridge.js. Project tools continue using their original bridge.
