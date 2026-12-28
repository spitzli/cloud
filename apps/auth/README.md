# Spitzli Auth

Spitzli Auth is the customer identity service for new Spitzli Cloud installations. It runs Better Auth on Bun with its own PostgreSQL database. The bundled sign-in form verifies a customer's mailbox using an eight-digit code sent over SMTP. The service publishes a standard OIDC issuer. Core owns workspaces, identity links and permissions.

## Install

Use Bun 1.4.3, a dedicated PostgreSQL database and a sending mailbox on a TLS-enabled SMTP relay. Run the following in `apps/auth`. Make the secret files readable only by the service user (mode 0600 or 0400). The database URL file holds the connection URL for the Auth database. The SMTP URL file holds an `smtp://` URL for mandatory STARTTLS (default port 587) or an `smtps://` URL for implicit TLS (default port 465). URL-encode credentials. Certificate verification is enabled.

```sh
bun install --frozen-lockfile
bun run build
export SPITZLI_AUTH_ORIGIN=https://auth.example.com
export SPITZLI_AUTH_CONSOLE_ORIGIN=https://console.example.com
export SPITZLI_AUTH_MAIL_FROM=login@example.com
export SPITZLI_AUTH_SECRET_FILE=/run/secrets/spitzli-auth-key
export SPITZLI_AUTH_DATABASE_URL_FILE=/run/secrets/spitzli-auth-postgres
export SPITZLI_AUTH_SMTP_URL_FILE=/run/secrets/spitzli-auth-smtp
```

Generate the Auth key once with `openssl rand -hex 32` and store it in the configured private file. Back it up alongside the database. Better Auth uses it to protect persisted signing keys and session material.

```sh
bun run migrate
bun server.ts admit customer@example.com
bun run start
```

Migration creates the Auth schema and binds the two first-party clients to their exact Console callbacks and distinct resources. Run migration explicitly during upgrades or after changing the Console origin. Admission creates an unverified address. The owner proves control by receiving a single-use code. The service records the provider subject for each new admission and session, and associates session events with request IDs.

The service listens on 127.0.0.1:3001. Override the port using `SPITZLI_AUTH_PORT`. Terminate HTTPS at a reverse proxy on the same host. Forward all paths from the dedicated Auth origin. For per-client IP rate limits, configure the proxy to overwrite `X-Real-IP` with the actual client IP and set `SPITZLI_AUTH_TRUST_LOCAL_PROXY_IP=true`. The default counts requests using the socket peer. Production session cookies are Secure, HttpOnly and SameSite=Lax. `SPITZLI_AUTH_LOCAL_HTTP=true` permits an exact HTTP issuer on 127.0.0.1 during development. The Console still needs HTTPS.

Startup checks the registered clients, resources, callbacks and signing keys. `GET /readyz` checks PostgreSQL connectivity. Verify SMTP delivery during installation. A delivery failure emits `auth.sign_in_mail_failed`. Configure proxy access logs for the Auth host to omit query strings and request bodies, which can carry sensitive authorization parameters.

## Configure Core and Console

Generate configuration from the same origins used by the issuer. The first command writes shell exports for the Core process. The other two print configuration fragments. Merge the account profile into the Core configuration and the Console fragment into its existing configuration.

```sh
bun profile.ts env
bun profile.ts core
bun profile.ts console
```

Core consumes the selected issuer through `CLOUD_ISSUER`. Spitzli Auth works through OIDC discovery, JWKS and UserInfo. The optional gRPC directory and identity administration plugins have separate configuration.

| Client | Callback on the Console | Access-token resource on the Auth origin |
| --- | --- | --- |
| spitzli-console | /api/auth/callback | /resources/api |
| spitzli-account | /api/account/callback | /resources/accounts |

The issuer is `<Auth origin>/api/auth`. Both public clients use authorization code with S256 PKCE. The issuer binds each client to one resource and includes its UserInfo audience when requesting OpenID. Access tokens use RS256 and expire after five minutes. Core pins the account client and requires verified UserInfo with the customer account claim. The generated profile reserves a distinct MCP audience.

Registration defaults to closed. To enable public registration intentionally, set `SPITZLI_AUTH_REGISTRATION=open` for the issuer, regenerate both profiles and enable them together. In that mode a new user can verify an email code and open a personal workspace. For closed installations, run the local admission command for each customer.

This profile covers customer product and account sign-in. Staff access requires a separately configured identity provider with stronger authentication such as MFA. Passkeys, federated enterprise login, delegated MCP grants and directory management remain outside this customer profile. Existing deployments with an explicitly configured issuer keep their identity bindings. Changing the issuer of an established installation requires a separate identity migration.

## Develop the browser pages

The login and consent routes are prerendered by SvelteKit on Bun. Use
`bun run dev` for a loopback UI preview at `/login` or `/consent`.
The preview does not run the issuer. Use test data only. The production
forms load one external script from the issuer's own `/login.js` route.
Bun compiles that script from `src/lib/login.ts` during prerendering.
Client routing and inline scripts stay disabled under the existing CSP.

After UI edits run `bun run test:ui`. This builds the pages and checks
both forms in Chromium with local synthetic responses. Deploy
`dist/login.html`, `dist/consent.html` and `dist/login.js` alongside the
issuer sources. Run `bun run start` after building. The server checks its
assets at startup. Database migration and admission remain independent.

## Qualify

From a repository checkout with the Rust toolchain, Docker and OpenSSL installed:

```sh
bun install --frozen-lockfile
bunx --no-install playwright install chromium
bun run check
bun run test:ui
./qualify.sh
```

The test builds Core and starts disposable PostgreSQL and Mailpit containers on loopback. It runs the Auth CLI migration twice, exercises closed and open enrollment, signs in with Chromium using an email delivered over mandatory STARTTLS, verifies signed tokens and UserInfo, and calls the real Core HTTP API. The account token provisions one personal workspace and the product token can list apps in its project. Reversed token use, cross-resource requests, missing PKCE, a wrong verifier and code replay are checked. Set `AUTH_TEST_CORE` to an explicitly selected prebuilt binary to skip the build.
