# Private plugin admission and delegated calls

Core authenticates the caller, checks the current IAM policy, resolves the
resource owner, and checks installation grants against the active release
before dispatch. The plugin API is internal. Keep the listener private and use
a separate gateway credential per installation. Authenticate both endpoints
when crossing hosts. Possession of this credential lets its holder issue
delegated calls, so never issue it to a customer, browser, or general operator
client.

## Selecting providers

The Rust provider registry accepts existing scalar dependency aliases and
explicit sets of providers. For example, a billing manifest can require
payment capabilities from one or more installations.

```yaml
name: billing
kind: billing
version: 0.1.0
requires:
  - installation: payments
    kind: payment
    version: "*"
    contract: "^1"
    capabilities: [checkout, session.read]
    multiple: true
  - installation: books
    kind: accounting
    version: "^2"
    optional: true
```

A payment provider can ship release 0.1.1 and implement contract 1.0.2.
Each version has its own check.

```yaml
name: example-payments
kind: payment
version: 0.1.1
contracts: {payment: 1.0.2}
```

Pass only enabled installations and capabilities verified by the host.
Verify service versions against the provider during admission. The registry
checks declared versions and does not probe network services itself.
Use `PluginInstallation<DependencyTargets>` for scalar and list bindings.
The legacy `PluginInstallation<String>` works unchanged for scalar callers.

The private PluginControl API uses one `DependencyBinding` per target.
Call `provider::registry::dependency_bindings` to group repeated aliases.
For example, the following records select exactly two payment providers.

```json
[
  {"requirement":"payments","installationId":"9007199254740993"},
  {"requirement":"payments","installationId":"9007199254740994"}
]
```

Run `resolve_selected_dependencies` before using the graph. The returned
map contains verified targets in binding order, indexed by caller
installation then dependency alias. Do not retry an uncertain payment
against a second provider. Use the original provider and operation ID to
reconcile it. Each configured target must match the release, kind, requested
contract, and every capability. A missing optional slot contributes zero
targets. Empty lists, duplicate targets, unavailable providers, cycles, and
undeclared bindings fail admission. Existing required single bindings without
a contract or capability list keep their alias-as-ID fallback. Revalidate on
changes to installation state, grants, releases, or routing.

## Authorizing an invocation

Use the generated `wire::plugin_control::InvocationContext` for one action.
Core must construct it from its verified actor and policy decision on a fresh
outbound request. Never pass through caller-supplied authorization or invocation
headers. Roles are descriptive. A plugin checks its own expected action, target
and installation. The context includes the precise granted action in
`permissions`, no user token, and a lifetime of at most five minutes.

* Keep installation and scoped resource IDs as canonical positive signed
  64-bit decimal strings. The OIDC actor is the pair of issuer and opaque subject.
* A request ID is 32 lowercase hexadecimal characters for audit correlation.
  For a write, require the same nonempty operation ID in the context and body.
  Enforce deduplication durably against the caller, installation, release,
  scope, action, operation ID and immutable payload. Context expiry alone
  cannot prevent a repeated delivery.
* For Tonic services mounted by `PluginServer::add_gateway_service`, attach
  the decision with `plugin_server::auth::attach`, then add the dedicated
  bearer credential. The interceptor authenticates the service and consumes
  the binary `spitzli-invocation-bin` metadata. The handler must call
  `auth::require` with its own operation requirements. Ordinary
  `add_service` routes cannot authorize a delegated actor.
* For an HTTP gateway, call `auth::attach_http`, then add the dedicated bearer.
  The `spitzli-invocation` value is standard padded Base64 of the Protobuf
  message. A standalone provider calls `auth::require_http` on each request.
  The Billing service uses this same HTTP metadata on its HTTP/2 gRPC routes.
  On persistent connections use `authenticate_http` at admission, then
  `verify` again for every message with the actual method and target.
  Reconnect with a new decision when the action, scope or expiry changes.
* The gateway and plugin should audit the request ID, operation ID, actor
  and decision without logging credentials or raw invocation headers.
  The common provider `RequestContext` remains correlation-only.

## Exporting the standalone Rust verifier

Build `wire` and pass the generated control source from that build to
`tools/export-plugin-auth.py`. The output contains Protobuf types generated
by Prost, the Cloud ID parser and the shared HTTP verifier. It requires axum,
base64, prost, subtle and url. Keep this output pinned with the receiving
plugin and regenerate when the contract or verifier changes.

```sh
cargo build --locked -p wire --message-format=json > target/wire-build.jsonl
out=$(jq -r 'select(.reason=="build-script-executed" and (.package_id | contains("/wire#"))) | .out_dir' target/wire-build.jsonl)
python3 tools/export-plugin-auth.py "$out/spitzli.plugin.control.v1.rs" ../cloud-plugin-billing/src/auth.rs
```

## Billing gateway deployment and operator API

The Billing v1 gateway accepts a private approval file through
`CLOUD_BILLING_DEPENDENCIES_FILE`. Without it Core permits invoice-only
configuration with an empty provider list and offers with no payment binding.
The three private billing gateway settings `CLOUD_BILLING_ADDRESS`,
`CLOUD_BILLING_INSTALLATION` and `CLOUD_BILLING_TOKEN_FILE` still apply.
The installation ID must match Billing. The gateway token must be distinct
from the local operator and payment-provider tokens.

Keep approvals and their manifests read-only on the Core host. Obtain the
SHA-256 hashes from the reviewed artifacts in the deployment process.
For example, from a staging directory containing both approved manifests,
inspect the exact files with this command.

```sh
sha256sum manifests/billing/plugin.yml manifests/stripe/plugin.yml
```

Replace both placeholders with the 64 lowercase hex characters for that
manifest. Paths are absolute or relative to the approval file.

```yaml
billing:
  manifest: manifests/billing/plugin.yml
  sha256: "<approved-billing-manifest-sha256>"
providers:
  stripe:
    manifest: manifests/stripe/plugin.yml
    sha256: "<approved-payment-manifest-sha256>"
    capabilities: [checkout, portal, reconcile, cancel]
```

At startup Core verifies every pinned manifest and validates the whole
dependency graph. The payment requirement in the Billing v1 manifest must
be optional, allow multiple providers, and declare a contract range and
all four operations. The capabilities in the approval file are explicit
deployment assertions. Independently validate the running providers and
their private endpoints when deploying them. A manifest hash covers the
manifest bytes only. Update the trust configuration on every replica and
restart Core to change the approved set. Use up to 32 short names matching
`[a-z][a-z0-9_-]{0,99}`. Each delegated context, including all payment
permissions and actor information, must fit in 4096 Protobuf bytes.

Use the authenticated operator API for day-to-day selection. The following
paths are relative to the operator gateway.

1. POST `/v1/operator/billing/describe` with `{}` to get action schemas and
   the intersection of approved aliases and providers available in Billing.
2. POST `/v1/operator/billing/snapshot` with `{}` to obtain the current
   revision. Supply a fresh operation ID for each write and the expected
   revision from the current state.
3. POST `/v1/operator/billing/configure` with the full settings object.
   The example selects one provider for a fresh installation.

   ```json
   {
     "operation_id": "configure_example_01",
     "expected_revision": 0,
     "data": {
       "enabled": true,
       "providers": ["stripe"],
       "invoice_terms_days": 14,
       "grace_days": 7,
       "automation": null
     }
   }
   ```

4. POST `/v1/operator/billing/publish_offer` using the advertised schema.
   Within `data`, use `"payment": null` for invoicing or bind a provider,
   its offer and exact revision, for example
   `"payment": {"provider":"stripe","offer":"hosting","revision":1}`.

Core revalidates the selected aliases against the registry before forwarding
these writes. The service receives `payment.<alias>` permissions for the
approved set when processing an already published offer. A binding cannot
grant access outside that set. Coordinate provider removal with reconciliation
and cancellation of existing subscriptions. The billing service's own
operator key is a separate high-privilege bootstrap channel and must stay
private.

Detailed instructions for the [private lifecycle gateway](GATEWAY.md) include deployment approvals, transport bindings, version changes and recovery.
