# Project notice · Spitzli Cloud plugin

A working [Spitzli Cloud](https://github.com/spitzli/cloud) plugin and the
starting point for your own. It contains one unary project read, its
Protobuf source, a pinned manifest and descriptor, typed non-secret settings,
both UI contributions and a Rust provider with tests. The provider returns a
notice, severity and optional project ID.

## Start your plugin

[Install the Spitzli CLI](https://docs.spitzli.cloud/developers/cli) and use
a new directory. You need Bun and a Rust toolchain for development.

```sh
spitzli plugin create invoice-status --namespace acme.invoices.v1
cd invoice-status
spitzli plugin test
```

A namespace selects a Rust extension. The CLI derives the title and crate
name from the directory and starts at version `0.1.0`. Use `--name` and
`--version` to override these defaults. Run `spitzli plugin dev` in the
project to try the read with synthetic data. The manifest's `cli.command`
exposes the approved read through `spitzli extension-read`.

## Layout

| Path | Purpose |
|---|---|
| `proto/example/projectnotice/v1/project_notice.proto` | The plugin contract: one service, one unary `Read`, its messages and `Configuration` |
| `buf.yaml` and `buf.lock` | Pinned public Core contract for `ProjectId` (see `NOTICE`) |
| `manifest.yml` | Bindings, permission, configuration message, UI contributions and the descriptor SHA-256 |
| `descriptor.bin` | Generated `FileDescriptorSet` of the plugin file without imports |
| `provider/` | gRPC provider. `build.rs` generates the bindings from the `.proto` in `manifest.yml`'s namespace |

## What Spitzli Cloud supports

- **One read per plugin.** One service with one unary RPC. Its input has a
  single `spitzli.cloud.v1.ProjectId project` field. Core fills it after
  authorizing the caller. Messages stay in your namespace and use typed
  fields (no `bytes`).
- **Bindings.** Core exposes the read over REST, public gRPC, WebSocket and
  MCP under the names in `manifest.yml`. Callers need an explicit project grant
  for the declared `permission`.
- **Typed settings.** `configuration` names a message in your package. Staff
  edit it per provider instance in the operator panel. Core validates it
  against the pinned descriptor and sends it with each call in the binary
  `spitzli-extension-config-bin` gRPC metadata. Use it only for non-secret
  values. Provider credentials stay in your deployment.
- **Declarative UI.** `installation_settings` renders a form from the
  configuration schema in the operator panel (`/plugins/{instance}`).
  `project_tools` lists the read in the customer Console
  (`/projects/{project}/tools`) for users whose grant Core confirms. Spitzli
  Cloud also supports [standalone UI plugins](https://docs.spitzli.cloud/developers/cli) in isolated frames.
- **Private plugins.** Add `private: true` to the manifest to hide all
  bindings from callers without a grant.

After changing the `.proto` or the namespace, regenerate and pin:

```sh
spitzli plugin descriptor          # write descriptor.bin and the SHA-256
spitzli plugin descriptor --check  # CI: fail if either is stale
```

## Build and run the provider

```sh
spitzli plugin test
spitzli plugin build
PROVIDER_LISTEN=127.0.0.1:50061 PROVIDER_TOKEN="$(openssl rand -hex 32)" \
  target/release/project-notice-provider
```

The provider listens on loopback only and accepts calls carrying
`authorization: Bearer $PROVIDER_TOKEN`. It logs one structured line per
read with Core's `x-request-id`, so Core's audit and the provider logs
correlate.

## Validate and call it with Spitzli Cloud

For optional Core integration tests, run these commands from the plugin directory with Docker available.

```sh
PLUGIN="$PWD"
git clone --branch main https://github.com/spitzli/cloud.git ../cloud
cd ../cloud
bun tools/plugin-sources.ts
bun install --frozen-lockfile
cargo build --locked -p server
target/debug/server validate-extension "$PLUGIN/manifest.yml" "$PLUGIN/descriptor.bin"
target/debug/server describe-extension "$PLUGIN/manifest.yml" "$PLUGIN/descriptor.bin"
just test-plugin "$PLUGIN" "$PLUGIN/target/release/project-notice-provider"
```

`just test-plugin` needs Docker. It starts disposable PostgreSQL state and
installs, approves and grants the plugin. It calls the read as an allowed and
a denied user and from another workspace, sets the first string setting
through the operator API and checks that the provider receives it.

To install it in a Spitzli Cloud deployment, give Core the files and the
provider credential, then approve, enable and grant:

```yaml
extension:
  manifest: /etc/spitzli/plugins/project-notice/manifest.yml
  descriptors: /etc/spitzli/plugins/project-notice/descriptor.bin
  provider_endpoint: http://127.0.0.1:50061
  provider_token_file: /run/secrets/project-notice-provider.token
```

```sh
server --config cloud.yml extension install
server --config cloud.yml extension enable-provider
server --config cloud.yml extension grant PROJECT_ID SUBJECT
```

## License

Apache-2.0. See `LICENSE` and `NOTICE`.


## Core Protobuf dependency

This plugin pins the public `buf.build/spitzli/cloud` schema with `buf.yaml`
and `buf.lock`. The plugin descriptor contains only the plugin contract.
The [Buf CLI](https://buf.build/docs/cli/installation/) resolves the locked
schemas for Rust code generation and descriptor checks during development.

## Releasing a plugin

Use Conventional Commits. Run **Semantic plugin release** from Actions on
`main` to preview the semantic version and changelog. Synchronize the package,
lockfile and manifest versions in a reviewed change. Dispatch again on
`main` with **publish** enabled and the approved version, such as `0.1.0`.
A pushed tag never starts a release. The GitHub source release includes a
generated changelog. Registering a runtime artifact is a separate step.
