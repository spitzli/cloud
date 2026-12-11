# Spitzli CLI

Build `target/debug/spitzli` with `cargo build --locked -p spitzli-cli`.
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

## Spitzli Cloud login profile

The hosted issuer is `https://auth.spitzli.cloud`. The native `Spitzli CLI`
application belongs to the `Spitzli Cloud API` project in the `Cloud`
organization. It uses S256 PKCE, a public client ID and a fixed loopback
callback. Use this profile against a Core gRPC deployment configured for this
product audience. The issuer does not grant Core project permissions.

```sh
spitzli --endpoint "$SPITZLI_ENDPOINT" auth login \
  --issuer https://auth.spitzli.cloud \
  --client-id 403471924639826107 --port 8976 \
  --scope 'openid urn:zitadel:iam:org:id:402958523660501179 urn:zitadel:iam:org:project:id:403471831660495035:aud'
```

## Provider-backed commands

Standard command groups follow public Core contracts. A future `spitzli storage`
group will use Core's Storage API. The installed backend implements the private
provider interface. Storage areas currently have an account REST API. The storage
command group will land with its public RPC contract and equivalent authorization.

The extension integration test uses a hidden diagnostic subcommand to verify
release pinning and authorization through Core against Project Status. It does
not represent the public command layout.

Use `--output json` for compact ProtoJSON. `operations watch` emits one JSON
record per event. `deploy --wait` emits the receipt first, then those event
records. Advance the resume cursor only after consuming an event. RPC and local
failures go to stderr with exit status 1. Argument errors use clap's exit
status 2. A failed or unknown operation causes a nonzero exit even when Core
initially accepted the deployment. Retrying a mutation requires identical
input and the same explicit idempotency key.

See the [generated command reference](../../docs/reference/cli.md) and each
command's `--help` for the available flags.
