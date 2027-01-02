# Spitzli CLI

The Apps, Builds and Operations commands and flags are generated from the
public Protobuf descriptor and the checked CLI mapping. Distribution commands
wrap the existing builder from inside a Spitzli Cloud checkout.

```sh
spitzli --endpoint https://api.example.net auth login \
  --issuer https://auth.example.net \
  --client-id spitzli-cli --resource https://api.example.net
spitzli apps list --project 123456789012345678
spitzli --output json deploy --project 123456789012345678 \
  --name sample --image registry.example.net/example@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --idempotency-key release-012345 --wait
spitzli operations watch --project 123456789012345678 \
  --operation 123456789012345679 --after 42
spitzli completions bash
spitzli dist plan distribution.example.yml
```

Browser login requires a native public client registered at the selected issuer
with S256 PKCE and a `http://127.0.0.1:<port>/callback` redirect. Use `--port`
when the issuer requires a registered fixed port. Supply the issuer's scope or
resource for the Core product API. Login stores the expiring access token in a
private file bound to the selected Core endpoint. Sign in again after expiry.
Use `--session-file` for separate profiles and `auth logout` to remove one
saved session. For CI, supply your scoped bearer credential in a private file
via `--token-file` and set `--endpoint` explicitly. `--ca-file` supports local
certificates.


## Install the CLI

[Release v0.2.1](https://github.com/spitzli/cloud/releases/tag/v0.2.1) targets
x86-64 and ARM64 on Linux with glibc, macOS and Windows. Each installer
checks the matching archive against `SHA256SUMS` and runs the CLI to verify
its version before replacing an existing installation. Set
`SPITZLI_INSTALL_DIR` to choose another directory.

On Linux or macOS, install to `~/.local/bin` and add it to your PATH.

```sh
curl -fsSL https://github.com/spitzli/cloud/releases/download/v0.2.1/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
spitzli --version
```

On Windows, use PowerShell and the Windows tar utility. Review the
downloaded installer and run it according to your local execution policy.
Add the installation directory to your user PATH to keep it across shells.

```powershell
Invoke-WebRequest -UseBasicParsing https://github.com/spitzli/cloud/releases/download/v0.2.1/install.ps1 -OutFile .\install.ps1
.\install.ps1
$env:Path = "$env:LOCALAPPDATA\Spitzli\bin;$env:Path"
spitzli --version
```

Windows sessions use `%LOCALAPPDATA%\Spitzli\session.json`. The CLI uses
Windows PowerShell to check file permissions. Token files must be owned
by the current user and accessible only to that user, SYSTEM and local
Administrators. Use WSL with the Linux CLI for Unix-only developer commands
including the plugin sandbox, workbench, scaffolding and SDK generation.

To run via npm, use the launcher from the GitHub release. The first run
downloads, verifies and caches the CLI for that platform and version.

```sh
npx --yes --package=https://github.com/spitzli/cloud/releases/download/v0.2.1/spitzli-cli-0.2.1.tgz spitzli --version
```

GitHub releases and registry availability are separate. Check the registry
before installing a specific CLI version from npm or crates.io.

## Local plugin development

These commands run before login and do not need a Cloud account. Use a
Unix host with Bun 1.4.3. The first run outside the Cloud
checkout expands the bundled development kit under the user's private cache
and installs its locked dependencies. Additional packages may be downloaded
on first use. A Cloud clone and Node.js are unnecessary for a standalone
SvelteKit UI. Rust extensions need rustup, Cargo and the pinned Buf
dependencies. Use only trusted source directories and synthetic data.

```sh
spitzli doctor
spitzli plugin create weather-card
cd weather-card
spitzli plugin dev
```

Open the printed UI URL. Edit `src/routes/+page.svelte`. The development
preview uses project 42 and keeps the checklist state during component edits.
The workbench uses its own loopback port. Stop both foreground processes
with Ctrl+C, then run

```sh
spitzli plugin test
spitzli plugin build
spitzli plugin validate
```

The build produces `dist/manifest.json` and `dist/index.html`. The Console
loader validates the manifest and single-page artifact, including the HTML
digest. The separate validate command checks the artifact already on disk,
building it only if absent. After source edits run build explicitly. The
approved host supplies the project over the isolated UI bridge in production.
The preview does not grant live permissions.

### Background sandbox

```sh
spitzli sandbox start --all
spitzli sandbox status --plugin hetzner --output json
spitzli sandbox reset --plugin stripe --scenario empty
spitzli sandbox stop
```

The CLI controls one instance per private development home. Override
`SPITZLI_DEV_HOME` with a short, owner-only directory for independent
instances. The default is `$XDG_CACHE_HOME/spitzli/dev` or
`~/.cache/spitzli/dev`. The control socket is separate from the workbench
HTTP port. Inspect `sandbox.log` there for startup failures. Commands do
not stop unrelated servers or foreground previews.

Use `--plugins billing,stripe` for one shared group. In `--all` mode each
plugin has its own fixture state and gRPC port. An unqualified reset
discards all groups' changes. Use `--watch` to reload handlers and
`--origin http://localhost:5173` for an external Connect-Web UI. To launch
an integrated preview use `spitzli sandbox start --all --ui --port 4401 --ui-port 5173`.
Omit port flags for available loopback ports.

### UI lab and client generation

- `spitzli ui dev` starts the SvelteKit lab with the Hetzner example and the workbench.
- `spitzli ui lab stripe` creates or reopens one typed fixture and Svelte component using a matching SDK. Workbench starter files live under `apps/console/ui/lab/<id>` in the active runtime. Outside a checkout this is a versioned cache. Move your work to a project before changing CLI versions.
- `spitzli sdk update --plugins hetzner,stripe` installs the bundled browser and Node SDK packages into a standalone UI project as local development dependencies. Keep the approved frame's network restrictions intact. SDK updates use the version shipped with the CLI.
- `spitzli sdk generate` regenerates existing provider packages in the Cloud checkout. In a separate project with `buf.yaml` it writes Protobuf-ES bindings to `.spitzli/generated`. It also refreshes the pinned Rust template descriptor when present. Add `--watch` to follow edits under `proto/`. Treat generated files as disposable.

### Rust extensions and native providers

```sh
spitzli plugin create weather-status --namespace acme.weather.v1
cd weather-status
spitzli plugin test
spitzli plugin validate
spitzli plugin dev --native
```

A namespace selects the bundled Rust template. Use `--kind extension`
to generate an example namespace, or `--template DIR` with an extension
to read a trusted local template. The CLI derives the title and defaults
to version 0.1.0. Override with `--name` or `--version`. Run
`spitzli plugin descriptor` to refresh the digest or add `--check` to
verify it without writing. The native extension workbench calls the compiled
provider's single project read with synthetic project 42. A failed rebuild
leaves the previous provider running. Use `spitzli sdk generate` after
schema edits to update the pinned descriptor. Core installation and
authorization are separate checks. Run `just test-plugin DIR PROVIDER` in
a Cloud checkout when testing those boundaries.

Outside a template extension `--native` selects the local Hetzner simulator.
Use `spitzli plugin dev --native-source /path/to/cloud-plugin-hetzner`
for your own compatible checkout. See the [provider prerequisites](../../tools/hetzner-sandbox/README.md).
The native simulator requires its pinned Rust toolchain and a warmed Cargo cache.


## Spitzli Cloud login and accounts

```sh
spitzli login
spitzli auth login
spitzli auth list
spitzli config set account you@example.net
spitzli --account other@example.net apps list --project 123456789012345678
spitzli auth logout other@example.net
```

The two login commands use Spitzli's hosted native PKCE client by default.
The browser shows a confirmation after the CLI has saved the session. Use
`spitzli login --open-guide` to continue to the CLI guide automatically.
The latest successful login becomes active. Select a different saved account
by its verified email or the ID printed by `auth list`. Each saved account
is bound to the issuer, OAuth client, immutable subject and configured Core
endpoint. Use `--session-file` for an independent credential store. Logout
removes the selected local session. An expired session needs a new login.

Run `spitzli tui` to open the interactive account dashboard. It shows saved
sessions, the login issuer and the configured Core endpoint. Use `↑`/`↓` to
move, `/` to filter, `Enter` to activate a session, `n` to sign in through the
browser, and `q` to close the dashboard. Use `spitzli auth list --output json`
for scripts. The dashboard also supports `NO_COLOR`.

Press `:` in the dashboard to open the command palette. Type a command such as
`apps list`, `config set project PROJECT_ID` or `deploy`, with the same options
as in the CLI. Select a suggestion with the arrow keys, complete it with `Tab`,
and use `F1` for the selected command's help. `Enter` runs the command and shows
its output. Use `Ctrl+C` to cancel a running command and `Esc` to return after
it finishes. Cancelling stops the local command. Operations Core has already
accepted keep running. The palette uses the current CLI command tree and inherits the
dashboard's explicitly configured account, endpoint, project and credential
file. Commands execute directly. Shell pipelines and redirection belong in
the normal terminal.

The Cloud-owned project grants `customer-login` individually. An authorized
Admin-organization account may sign in using the same identity and Admin MFA
policy. The product token grants no Staff API access. Core still applies its
project permissions.

Hosted accounts default to `https://api.spitzli.cloud`, including accounts
saved before the default existed. Remote commands at that origin probe for
Core gRPC without sending the saved token while the public API is being
rolled out. For testing another Core, sign in with `--endpoint` or
`SPITZLI_ENDPOINT` set to that installation. Use
`CLOUD_API_AUDIENCE=403471831660495035` and an explicit `api_clients` list
containing `403471924639826107` for a CLI-specific Staging profile. A custom
issuer requires an explicit `--issuer`, `--client-id` and `--endpoint`.

## Server compatibility

Before sending credentials, remote commands read the server's public
`/.well-known/spitzli-api` document and compare its API protocol range with the
range built into the CLI. CLI and server product versions may differ. If the
ranges do not overlap, the command stops and states which side to upgrade.
Servers without this document are rejected too.

Local commands such as `completions`, `config`, `auth list`, `auth logout`,
`plugin` and `sandbox` skip the check. So do login, which contacts only the
identity issuer, and `addon stripe`, which checks its own endpoint version.

## Provider-backed commands

Standard command groups follow public Core contracts. The
[`spitzli storage` commands](#workspace-file-storage) use the account HTTP
API for workspace files. The configured S3 or SFTP provider handles the
bytes behind Core.

### Project extension commands

A Rust extension can contribute one unary project read with `cli.command` in
its release manifest. The extension scaffold calls it `read`. From the
scaffold directory, after an administrator installs and approves those exact
artifacts, use a Core account with the corresponding project permission.

```sh
spitzli extension-read acme.weather.v1 read --project "$PROJECT_ID"
```

The defaults are `manifest.yml` and `descriptor.bin`. Supply `--manifest` and
`--descriptor` for files elsewhere. The [Project Status example](../../examples/m5-project-status/manifest.yml)
uses `example.projectstatus.v1 status`. The CLI checks the command, namespace,
descriptor digest and RPC shape, then sends the manifest digest to Core for
release matching. Core checks authorization. No plugin executable runs in the CLI.

### Operator addons

On a trusted operator host, `addon` discovers actions and input schemas from
the private Core plugin catalog on every invocation. It works with approved
releases declaring actions, such as [Notes](../../examples/plugin-control/release.json).
Use the private HTTPS origin or an HTTP loopback IP. Supply dedicated staff
credentials in files owned by your user with mode 0400 or 0600. The CLI
keeps these separate from your Cloud account and never follows redirects.

```sh
export SPITZLI_OPERATOR_ORIGIN=http://127.0.0.1:8090
export SPITZLI_OPERATOR_TOKEN_FILE=/run/secrets/operator/access
spitzli addon list
spitzli addon describe "$INSTALLATION_ID"
spitzli addon manage "$INSTALLATION_ID" diagnostics
```

Select an active, callable installation. Use a granted action name and the
JSON object specified by its `inputSchema`. Core validates the input.
For the Notes example, `greet` is a write. Use its current revision and
save the operation ID before submitting.

```sh
printf '%s\n' '{"name":"World"}' > greet.json
OPERATION_ID=$(openssl rand -hex 16)
spitzli addon run "$INSTALLATION_ID" greet --input greet.json \
  --revision "$REVISION" --operation-id "$OPERATION_ID" --confirm
```

Only retry the exact same request with that ID. Recheck state after a
timeout or revision conflict. Read actions generate their own operation ID
when omitted. Lifecycle changes through `addon manage` require the same
write flags plus a fresh MFA proof in `SPITZLI_OPERATOR_STEP_UP_FILE`.
Supply the [method fields](../operator/plugin-client.ts) in `--input` without
`method`, `revision` or `operationId`. Use provisioned aliases for secret slots.

### Native Stripe test plugin

Stripe's standalone billing plugin exposes a separate private API. On its
host, point the CLI at its loopback listener and select its **operator**
token file. Keep Stripe API keys, webhook secrets and the Billing service
token out of the CLI. This requires a configured test installation.

```sh
export SPITZLI_STRIPE_ORIGIN=http://127.0.0.1:8790
export SPITZLI_STRIPE_OPERATOR_TOKEN_FILE=/run/secrets/stripe/operator
spitzli addon stripe
spitzli addon stripe status
spitzli addon stripe products_list
spitzli addon stripe configuration_get
```

The first command lists supported schemas from `/billing/describe`.
For a settings update, copy the [sample input](../../examples/stripe-cli/settings.json)
to `settings.json`, set the current settings revision and review both flags.

```sh
spitzli addon stripe settings --input settings.json --confirm
```

`products_create` and `configuration_replace` also require a JSON file and
confirmation. A configuration replacement needs the complete editable
document with its original revision. Reload on HTTP 409. OAuth, payment
sessions and subscription changes stay with the operator and Billing flows.

### Test the standalone Stripe bridge

The `stripe-cli` CI job checks out [Stripe v0.1.1](https://github.com/cloud-plugin/stripe/releases/tag/v0.1.1)
next to Cloud. Build both debug binaries, pull `postgres:19.0-alpine` in a
local Docker daemon, install psql 19 and run `python3 -B tests/stripe_cli.py ../stripe`.
The test discovers six actions and checks a settings change, missing
confirmation and a stale revision. It uses synthetic credentials and a
disposable database. It does not submit a payment.

## Set a project and workspace

```sh
spitzli config set workspace "$WORKSPACE_ID"
spitzli config set project "$PROJECT_ID"
spitzli config list
spitzli apps list
```

Defaults are saved for the selected account and Core endpoint. Re-signing in
to the same profile keeps them. Use `--account` to inspect or edit another
saved profile. `--project` overrides `SPITZLI_PROJECT`, which overrides the saved
project. Explicit flags and environment variables do not change the stored
defaults. For token-file automation, set the project with the flag or environment.

Changing or unsetting the workspace clears the previous project default. App,
build and operation RPCs require a project ID. The workspace default is stored
as context for workspace commands and is not used to infer a project. Use
`spitzli config unset project` to remove only the project default.

Use `--output json` for compact ProtoJSON. `operations watch` emits one JSON
record per event. `deploy --wait` emits the receipt first, then those event
records. Advance the resume cursor only after consuming an event. RPC and local
failures go to stderr with exit status 1. Argument errors use clap's exit
status 2. A failed or unknown operation causes a nonzero exit even when Core
initially accepted the deployment. Retrying a mutation requires identical
input and the same explicit idempotency key.

Regular terminal output uses tables, status lines and confirmations. For
example, `auth list` marks the active account and shows its session state.
Colors are used only on a terminal and can be disabled with `NO_COLOR`.
Use `--output json` when parsing responses in scripts.

See the [generated command reference](../../docs/reference/cli.md) and each
command's `--help` for the available flags.

## Workspace file storage

Storage commands use the account HTTP API. Select a saved account whose access
token Core accepts for account requests, or pass its access token in a private
`--token-file` with an explicit `--endpoint`. Supply the workspace and file
area for every command. File IDs come from upload receipts and list results.

```sh
spitzli storage upload --workspace 12 --area 34 --idempotency-key invoice-2026-12 invoice.pdf
spitzli storage list --workspace 12 --area 34
spitzli storage get --workspace 12 --area 34 "$FILE_ID"
spitzli storage download --workspace 12 --area 34 "$FILE_ID" invoice-copy.pdf
spitzli storage delete --workspace 12 --area 34 "$FILE_ID"
```

Upload accepts regular files from 1 byte to 64 MiB. It stages a private
temporary copy while computing SHA-256. Retry with the same idempotency key and
file contents after an uncertain upload. Use `--name` to override the local
filename. Downloads verify the length and SHA-256 before publishing a new file
at the chosen destination. List accepts `--after` with the previous page's
`nextCursor`. All five commands also appear in the TUI command palette.

## Resource IAM policies

IAM commands use the native Protobuf gRPC service. Supply a verified account access token
via an account session or a token file. An API-audience token used for
ordinary app commands does not satisfy account authentication.

```sh
spitzli --endpoint "$CLOUD_ENDPOINT" --token-file "$ACCOUNT_TOKEN_FILE" \
  iam get projects "$PROJECT_ID" > policy.json
spitzli --endpoint "$CLOUD_ENDPOINT" --token-file "$ACCOUNT_TOKEN_FILE" \
  iam set projects "$PROJECT_ID" policy.json
spitzli --endpoint "$CLOUD_ENDPOINT" --token-file "$ACCOUNT_TOKEN_FILE" \
  iam test "$PROJECT_ID" apps.read apps.deploy
```

Edit the exported bindings and keep the ETag. If another admin has already
changed the policy, fetch it again and merge your edit. Adding `--deny` to
`iam get` or `iam set` selects the Deny policy. The resource kind can also be
`organizations` or `workspaces`. Allow bindings use a catalog role as
`grant` and may have an absolute Unix expiration in `expiresAt`. Deny bindings
use an app permission as `grant`. Each binding identifies the affected
principal by its decimal ID.

Use `iam groups ORGANIZATION_ID` and `iam create-group ORGANIZATION_ID NAME`
to find or create organization groups. `iam set-group-members ORGANIZATION_ID
GROUP_ID FILE` takes a JSON object with the group's `etag` and a `members`
array of decimal principal IDs. Use a group ID in an IAM binding to give the
group access to a resource in its organization.


Project owners can use `iam set-delegate PROJECT PRINCIPAL --expires-at UNIX_SECONDS`.
Delegates use `iam delegated-policy PROJECT` to get the bindings they own and the
ETag needed by `iam change-delegated-binding FILE`. Only Reader and Deployer
bindings for other active workspace users are eligible. Omitting `--expires-at`
revokes the delegation and removes its outstanding grants.

When workload exchange is enabled, `iam set-impersonator FILE` configures a
project-scoped grant. `iam impersonate WORKSPACE SERVICE_ACCOUNT PROJECT` returns
a short-lived bearer credential for the `spitzli.workload.apps` audience and
`apps.read` scope. Treat its stdout as a secret. With that bearer in a protected
token file, use `iam service-account-apps PROJECT`. Core reevaluates the grant
and the service account's app access when the credential is used.
