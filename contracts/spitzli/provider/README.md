# Private provider contracts

Each service under this directory has a versioned Protobuf package. The
registry checks the release version separately from the service contract.
The [manifest schema](../plugin/manifest/v1/plugin.schema.json) describes the
available kinds. A known kind alone does not activate a provider.

Rust providers import generated clients and server traits from
`wire::providers::<kind>::v1`. The new private descriptor set is available
as `wire::PLUGIN_DESCRIPTORS`. The existing identity, hosting and common
bindings remain in `wire::identity`, `wire::hosting` and
`wire::provider_common`. The public Cloud SDK has a separate method catalog.

## Compatibility

Plugin releases are versioned independently of Core. A release states which
host interfaces it was built for and the registry checks three separate
things. None of them implies another.

| Declaration | Checked against | Example |
| --- | --- | --- |
| `compatibility.core` | Core release of this build | `">=0.2.0, <0.3.0"` |
| `compatibility.uiBridge` | [UI bridge](../plugin/ui/v1/bridge.schema.json) protocol, currently 1.0.0 | `"^1"` |
| `requires[].version` and `requires[].contract` | Release and service contract of each bound installation | `"*"` and `"^1"` |

A directly pinned provider manifest declares them in YAML:

```yaml
name: billing
version: 0.2.0
capabilities: [billing, metering, invoicing]
compatibility:
  core: ">=0.2.0, <0.3.0"
contracts:
  billing: 1.0.0
  metering: 1.0.0
  invoicing: 1.0.0
requires:
  - installation: payments
    kind: payment
    version: "*"
    contract: "^1"
    optional: true
    multiple: true
    capabilities: [checkout, portal, reconcile, cancel]
```

A [packaged release](../plugin/manifest/v1/plugin.schema.json) uses the same
`compatibility` keys in its JSON manifest.

* Every host range needs an upper bound. `*` and `>=0.2.0` are rejected when
  the manifest is read, because they would approve each later breaking
  release. During 0.x a Core minor release can break plugins, so state one
  minor line. `^0.2` equals `>=0.2.0, <0.3.0`.
* Core compares ranges with its release number only. `0.2.0-rc.1` and a
  rebuilt `0.2.0+build` count as `0.2.0`.
* A manifest without `compatibility` makes no claim and is admitted. Core
  0.1 rejects the field as unknown, so ship manifests that declare it only
  to Core 0.2.0 or later.
* Prefer a service contract range over a plugin release range in `requires`.
  Two plugins then release independently while the contract holds.
  Declare `uiBridge` only for releases with an embedded frame.
* `compatibility.console` in a packaged release is validated as a range and
  published in the catalog for Console clients. This field is informational
  in 0.2.0. Console and Core versions can diverge. The separate UI-only
  loader requires an exact match for `uiLibrary`.

`resolve_selected_dependencies` applies the host check to each installation
it visits, so a routed graph never contains a release built for another
Core. `target_violations` lists every fault of a complete deployment and
`introduced_violations` compares a planned deployment with the current one.
Use them to test a planned Core release with `HostVersions::new`. See the
[gateway](../plugin/control/GATEWAY.md) for how install, upgrade and
uninstall use this check.

## Implementation status

The following services have executable Rust adapters. Register them with
`PluginServer::add_gateway_service` using a dedicated gateway credential.
See [the loopback test](../../../crates/provider/tests/services.rs) for setup.

| Kind | Service | Adapter |
| --- | --- | --- |
| [cache](cache/v1/cache.proto) | Cache | `provider::services::CacheAdapter` uses the scoped `CacheBinding`, existing byte/TTL limits and the deployment's Cache implementation. Only installation and project scopes are supported. |
| [queue](queue/v1/publisher.proto) | Publisher | `provider::services::QueueAdapter` binds one durable publisher, scope and topic. Success means confirmed broker acceptance. A retry preserves message_id and consumers must deduplicate. The transient memory queue cannot serve as this publisher. |

The following services provide schemas, generated clients and server traits.
Each implementation still requires a provider connection, feature and
placement verification and acceptance of its real side effects.

| Kind | Service | Responsibility |
| --- | --- | --- |
| [database](database/v1/database.proto) | Databases | Managed databases, observed placement, role rotation and retirement |
| [accounting](accounting/v1/accounting.proto) | Accounting | Balanced journal postings, settlement and evidence references |
| [tax](tax/v1/tax.proto) | Tax | Expiring tax quotes, invoice commitments and reversals |
| [support](support/v1/support.proto) | Support | Actor-bound inbox sessions, cases and messages |
| [mail](mail/v1/mail.proto) | MailDelivery | Transactional submission and separate delivery evidence |
| [notification](notification/v1/notification.proto) | Notifications | Approved channel destinations and localized templates |
| [backup](backup/v1/backup.proto) | Backups | Snapshots, digest verification and isolated restoration |
| [git](git/v1/git.proto) | SourceControl | Forge refs, pinned exports and commit checks |
| [build](build/v1/build.proto) | Builds | Isolated builds, immutable outputs, logs and provenance |
| [container_registry](container_registry/v1/container_registry.proto) | ContainerRegistry | OCI digest resolution, verification and promotion |
| [observability](observability/v1/observability.proto) | Observability | Bounded metrics and trace queries. Use standard OTLP for ingestion. |
| [secrets](secrets/v1/secrets.proto) | SecretBindings | Binding metadata, rotation and leases for workload identities |
| [pubsub](pubsub/v1/pubsub.proto) | PubSub | Authorized fan-out and durable subscription bindings |
| [stream](stream/v1/stream.proto) | Streams | Ordered append, bounded reads and monotonic consumer offsets |
| [registrar](registrar/v1/registrar.proto) | DomainRegistrar | Approved purchases and renewals against expiring quotes |
| [certificate](certificate/v1/certificate.proto) | Certificates | Issuance, renewal and revocation for verified domains |
| [network](network/v1/network.proto) | Networks | Isolated networks and owned workload bindings |
| [ai](ai/v1/ai.proto) | Inference | Approved model revisions, generation, embeddings and usage evidence |

The [Billing API](../billing/v1/README.md) defines Billing, Payment, Metering,
Invoicing and Entitlements. The existing managed compute, DNS, bucket and
identity APIs keep their established authentication contracts.

## Invocation and implementation rules

1. Validate the installation, pinned release, scope, current actor permission
   and dependency grants before dispatch. The provider verifies the
   authenticated [invocation](../plugin/control/README.md) and compares it
   with the [request binding](runtime/v1/runtime.proto) through
   `provider::services::authorize` or `authorize_change`. The body alone
   cannot authorize a call. Match the private credentials to the approved
   backend endpoint and never copy a customer token to an upstream API.
2. Validate ownership of every target, artifact, credential, destination and
   approval in that scope. Treat IDs as canonical decimal strings when they
   are Core IDs. Operation IDs and external references remain opaque. A
   provider that lacks the requested scope or feature must reject it.
3. Before an external effect, persist the exact intent and installation,
   release, operation, scope and actor bindings. Return the original result
   on an identical replay and reject a conflicting reuse. Reject unsupported
   revision preconditions. For ambiguous outcomes, reconcile before another
   effect. A durable receipt can remain in RECONCILING until evidence exists.
   Cache entries are explicitly disposable and cache TTL is relative to each
   accepted write. The queue retains its existing at-least-once semantics.
4. For services supporting Inspect, pass the observed ProviderInfo to
   `PluginInstallation::verify_inspection`. This checks the pinned service
   version and approved features. It never grants capabilities based on an
   adapter's claims. Verify actual provider region and processing boundaries
   independently. For this deployment all application data, builds, backups
   and external processing require EU placement.
5. Keep secret values, session handoffs, prompts, mail contents and customer
   payloads out of logs. Audit only safe request, actor, operation and outcome
   metadata. Use approved secret slots and scoped file references.

## Local verification

From the Cloud checkout with plugin sources and Node/Bun dependencies present:

```sh
node_modules/.bin/buf lint
cargo test --locked --offline -p provider -p wire
cargo clippy --locked --offline -p provider -p wire --all-targets -- -D warnings
just contracts-check docs-check
```

The tests check private/public descriptor separation, qualified RPC request
bindings, version drift and provider manifest support. The cache and queue
test uses an actual HTTP/2 server, a MemoryCache and a fixture publisher. It
does not certify a production broker or external provider.
