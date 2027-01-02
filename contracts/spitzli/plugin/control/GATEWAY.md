# Private plugin gateway v1

The operator gateway drives independent, already deployed plugin services.
Core never runs a binary supplied through a browser. The process supervisor
starts the approved service and owns the network boundary. A deployment
approval names a loopback socket and pins a release. An installation is
scoped to exactly one target. Approval, installation and activation are
separate steps.

## Enable the gateway

1. Build the server with PostgreSQL and apply [migration 0075](../../../../providers/postgres/migrations/0075_plugin_control.sql)
   with the existing migration runner. Grant only the installation configuration
   role access to the private functions.
2. Start the plugin service with its own gateway credential. Check its
   provenance and listen address. Never accept a credential from a release
   manifest. Mount separately approved aliases for secrets inside the plugin.
3. Set CLOUD_PLUGIN_CATALOG to the private JSON approval file and start
   config-serve with operator identity enabled. Reload by restarting the
   gateway with the approved file on each replica. The current profile
   requires one backend per independently versioned package. Keep both
   revisions available during upgrade and rollback.
4. Sign in as named staff. Use **Plugins** to install, configure and bind
   the release. Explicitly select grants before activation. A fresh MFA
   proof is required for every configuration and lifecycle write. No
   plugin action is published to the public customer API by this process.

```sql
GRANT EXECUTE ON FUNCTION read_plugin_control(),
  plugin_control_receipt(text,text),
  apply_plugin_control(bigint,text,text,text,text,text,jsonb)
TO sandbox_config;
```

Replace the example role for deployment. No table grant is required.
The deployment file has this shape. Use an actual digest from the package
builder and an independently provisioned owner-only token file.

```json
{
  "installations": [{
    "id": "123",
    "scope": {"kind":"installation"},
    "releases": [{
      "entry":"notes/release.json",
      "sha256":"REPLACE_WITH_APPROVED_SHA256",
      "endpoint":"127.0.0.1:8127",
      "tokenFile":"/run/private/notes-gateway",
      "secretAliases":[]
    }]
  }]
}
```

Supply a canonical positive decimal string for each ID. For organization,
workspace, project or app installations, add an id to scope. A dependency
must have the same scope or be installation-wide. Core checks that the
target exists and stays available. A project may also receive an explicitly
approved [private data and jobs runtime](../runtime/v1/README.md).
The database namespace is exclusive to that installation. Do not repoint
it at another tenant. The gateway never mounts plugin-admin DB credentials.

## Package and transports

The [example](../../../../examples/plugin-control/README.md) contains a template,
a separate demo process and the local test commands. The pinned release
envelope contains a manifest, optional stricter JSON schemas, public defaults,
labels and gettext translations. The gateway verifies the manifest against
the repository schemas. It checks the package digest and descriptor bytes,
and for binary releases the on-disk executable hash. Deployment tooling must
separately attest a running process or OCI digest. Hashes alone cannot
authenticate an untrusted source. Keep a separate pin for each approved
version and never reuse an installation ID for a different scope.

The gateway derives its action inputs and outputs from the pinned Protobuf
descriptor. Override an input by name in schemas to add form constraints.
The settings key is reserved for configuration. Core validates both JSON
and the actual dynamic Protobuf type. Settings and references each have
a 4096-byte transport limit. Use secret slots and approved alias names
for every credential. Never put secrets in schemas, forms, examples,
action results, operator logs or error details.

These resources are relative to /v1/operator/plugin-control on the private
configuration listener. Use a valid staff bearer for each request.

| Resource | Purpose |
| --- | --- |
| GET /catalog | Current scoped installation records, release pins, choices and action definitions |
| GET /openapi.json | OpenAPI 3.1 plus per-installation input and output definitions |
| POST /{id}/{method} | install, configure, bind, activate, disable, upgrade, uninstall, invoke, diagnostics |
| GET /ws | WebSocket RPC. Terminate WSS at the private TLS edge. |
| /mcp | Streamable HTTP MCP. Active grants are exposed as plugin.{id}.{action}. |
| POST /webhooks/{id}/{endpoint} | Optional signed ingress. Expose only approved webhook paths to senders. |

The gRPC listener uses the same HTTP/2 socket. [PluginControl](v1/control.proto)
supports typed installation and configuration. [OperatorGateway](v1/gateway.proto)
accepts schema-driven operations. The trusted CLI and Node/Bun SDK share the
[operator contract](../../../../apps/operator/README.md#private-node-24-and-bun-client).
No second global method catalog is required for a new action.

An invocation body looks like this:

```json
{"revision":3,"operationId":"7a514291014f4c51a496205446aa7d45","action":"greet","input":{"name":"Sam"}}
```

For WebSocket use an envelope with id, installationId, method and request.
Use method catalog without installationId or request for discovery. An
operator WebSocket rechecks identity on each message. Browser Origins are
rejected on this private channel. The Console calls the API server-side.

## Recovery and operational limits

* Install starts disabled at revision 1. Configure replaces the entire value
  and alias map. Bind replaces dependencies. Upgrade also handles rollback.
  It requires a disabled installation, complete destination configuration,
  explicit rebinding and new grants. Install and upgrade require an eligible
  active provider for each mandatory slot. Until Bind, the disabled release
  has no selected targets. Bind and activation validate the selected graph.
  Uninstall leaves a terminal tombstone.
  Data retention is a separate operator decision.
* Install, upgrade and uninstall check the whole resulting deployment, not
  only the changed installation. The check covers every installed release,
  enabled or disabled: the [Core and UI bridge ranges](../../provider/README.md#compatibility),
  and for every binding the kind, release range, contract range and
  advertised capabilities of its target, plus missing targets and cycles.
  A change that adds a fault yields a conflict and Core logs each fault with
  the installation. Faults that already exist do not block an unrelated
  change or the step that repairs them. Examples: a release built for
  another Core cannot be installed, a provider cannot move to a contract its
  dependents exclude, and an installation cannot be removed while another
  one, even a disabled one, is bound to it. Upgrade or rebind the dependent
  first.
* A release outside the host's ranges stays listed after a Core update. The
  catalog marks it with `compatible: false` beside its `compatibility`
  ranges and the top-level `host` versions. Its installation is not
  callable and cannot be activated or chosen as a dependency until it moves
  to a compatible release.
* A stale revision yields a conflict. Reload before issuing a new change.
  Reuse the same 32-character lowercase hex operation ID for an identical
  retry. Successful write replays return a receipt, without disclosing the
  previous output. A 60-second lease excludes overlapping admissions.
  The provider must also deduplicate effects across server failures. An
  expired lease is not proof that the original effect failed.
* The private provider receives PluginAction.InvokeAction with a typed Any,
  the exact release, scope and request ID, a separate gateway credential
  and a short-lived invocation context. spitzli-extension-config-bin holds
  encoded settings. spitzli-bindings-bin contains JSON dependency IDs,
  secret references and revision. Only the provider resolves secret values.
* The gateway rechecks the registry epoch after provider IO. If a release or
  grant changed, inspect the operation before repeating any external effect.
  The configuration role can inspect receipt status through the private
  function. No full input or provider response is stored in the receipt.
* Enabling a release does not provision third-party accounts, purchase
  resources or publish externally. Provider location, restoration,
  regional processing and effect recovery require provider-specific evidence.
