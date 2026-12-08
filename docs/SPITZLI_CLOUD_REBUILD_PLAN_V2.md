# Spitzli Cloud · API-first greenfield rebuild

**Coding-agent implementation brief, revision 2.5 · 5 December 2026 · English working specification**

**Owner intent.** Build a lightweight cloud control plane that an operator can run on a Linux host and connect to the infrastructure and commercial systems they choose. Public gRPC, REST, WebSocket and MCP are first-class interfaces. A product plugin declares each operation once, with a typed request, response, errors, events and permissions. Operators can use Kubernetes, Docker, a hypervisor or a combination. The first release has to prove this architecture through actual clients and a real provider. Interface design for the Console belongs to the web developer.

**Authority for implementation.** Start with the current product requirements and an empty tree. Section 2 defines the entire permitted continuity with the previous implementation. Only the contributor's credited performance concepts and the Console technology choice have that status. All other engineering choices need a reason grounded in the new product. Proposed defaults and examples below give the agent a starting point. They can be replaced when another implementation meets the stated acceptance criteria better.

## 1. Execution mandate and ownership

1. Start from an empty project tree in a new workspace or Git worktree. Protect the legacy refs, history and uncommitted work. Use the pinned history for contributor attribution and the stated Console handoff. Start implementation using this brief and fresh source files. Do not use a checkout of the old code as the initial project tree. Write production code, schemas, migrations, test fixtures, tests, CI, documentation and assets fresh. Do not cherry-pick, vendor, mechanically translate or regenerate from old files. Package names and compatible tools can be selected from their upstream distributions. Preserve attribution for the contributor's ideas and respect the project's existing licensing decision.
2. The only legacy engineering ideas approved for deliberate carry-over are the contributor's performance concepts in section 3. Each is a hypothesis attached to an actual use case. Other capabilities in this brief come from the owner's product direction and new design. A feature in either old branch alone does not enter the backlog. Old customer data, external client contracts or identity registrations, if still in use, are an operational inventory item. A later import or transition requires a deliberate plan.
3. **API first.** Deliver the contract, four runnable adapters, SDKs, generated reference, test infrastructure and one complete provisioning flow. All early milestones run headlessly. Hand the web developer the hybrid TypeScript SDK defined in section 7.1, error/event schemas, stable synthetic examples and an authenticated local sandbox. Product screens, navigation, branding, component library decisions and the website are outside the coding agent's initial deliverables.
4. **Keep the Core small.** Spitzli IAM is a mandatory part of the Rust Core. It authorizes access to cloud resources before any provider runs. Zitadel runs as infrastructure and supplies identities over OIDC/OAuth. Kubernetes, Docker, billing, builds, DNS, storage and DB operators are optional integrations. Trusted built-ins may run in-process via typed Rust traits. Third-party providers initially run as separate processes. Customer application traffic, SQL queries, container images and volume data have dedicated data-plane endpoints.
5. Write short ADRs for irreversible choices. Use small, reviewable increments with actual command results. A phase marked complete must satisfy its listed gates. Develop on disposable infrastructure. Publishing packages/docs, cutting over DNS, changing production or charging a customer are separate operator actions. This plan requests no changes to the existing GitHub branches.

**First handoff.** Implement milestones M0–M3 in section 10. This delivers headless, verified public interfaces and a typed external plugin. M4 proves actual infrastructure provisioning without Kubernetes. M5 proves independently installable product types. M5b covers additional private provider transports if commissioned. Later product milestones can follow demand. A successful early milestone may describe precisely which guarantees it has exercised.

### 1.1 Engineering standards and definition of done

These rules apply to every first-party crate, plugin, SDK and test. The same checks run locally and in CI.

- **Names and responsibilities.** Give each internal crate a short name that describes its job. The repository already supplies the product context. The IAM crate is `iam` at `crates/iam`. Use descriptive names for functions and data. Keep each function focused on one operation whose inputs, result and side effects are clear at the call site.
- **Readable Rust control flow.** Handle invalid input and denied requests early. Use `?` for error propagation, `let … else` when a missing value ends the operation, and an exhaustive `match` when a domain enum determines the behavior. Keep the successful path easy to follow. Rewrite nested `if`/`else if` pyramids and long chains that repeatedly inspect the same state. A short conditional is appropriate for a simple choice.
- **Typed contracts end to end.** Represent IDs, states, commands, events and domain errors with named types. Use fallible conversion at trust boundaries and `Result` for recoverable failures. First-party TypeScript, including generated SDK interfaces and tests, must pass strict checking with zero explicit or implicit `any`. Receive untrusted input as `unknown` and validate it before use. Protobuf, JSON and runtime plugin descriptors follow the contract rules in section 5.1. A type assertion or a lint suppression cannot substitute for validating input.
- **Rust standards.** Pin the supported toolchain, use idiomatic Rust naming and explicit public types, and inherit workspace lint settings in each first-party crate. Use safe Rust throughout the Core and IAM. Return typed errors for malformed input, denied requests and dependency failures. Production request and worker paths must handle those cases without `unwrap()`, `expect()` or `panic!()`. Keep panic-on-failure assertions in tests readable.
- **Test the promised behavior.** Every new or changed behavior needs an automated test that fails if it regresses. Every bug fix includes a regression case. Cover success, rejection, invalid input and boundary cases as applicable. Test pure decisions at the unit level, storage and provider contracts at their actual boundaries, and public workflows through real clients. Exercise retries, concurrency and recovery where an operation can have side effects. Review coverage for missed paths and record the tests that cover each milestone’s acceptance criteria.

**Release and runtime defaults.** Use the pinned toolchain and lockfile, workspace lints, `just check` and an advisory and license check. Bound request bodies, connection waits and worker queues. Keep authorization reads on authoritative storage. Commit audit evidence and the outbox with accepted commands as in section 8. Use in-memory batching or loss only for telemetry that can tolerate it.

**Network and execution boundaries.** Accept forwarded client addresses only from explicitly trusted proxies that overwrite client-supplied forwarding headers. For user-controlled URLs, bind connections to the validated destination address, preserve hostname verification and repeat validation for each permitted redirect. Enforce egress restrictions for subprocesses as well. Run untrusted builds within a qualified isolation boundary, with syscall filtering as an additional control. Budget header reads, idle keepalive and request execution separately.

**Performance choices.** Measure allocator changes, LTO, thread-per-core, database pool changes and CPU tuning against representative p95/p99 latency, throughput and resource use. Build release artifacts for a verified fleet CPU baseline. Track native build dependencies explicitly, including the TLS crypto backend.

## 2. What may carry over

| Item | Instruction to the coding agent |
|---|---|
| Contributor performance concepts | The eleven ideas in section 3 are eligible for reuse as hypotheses. Credit the contributor, design the remedy independently and measure it when the relevant workload exists. Deferring or rejecting one is a valid outcome. |
| Technology of the future Console | Give the web developer a TypeScript SDK and fixtures compatible with React, Vite, TanStack Router/Query, Tailwind, Zod and Bun. The web developer designs the screens, components and interactions afresh. Earlier package versions provide context only. [Console manifest](https://github.com/spitzli/cloud/blob/2cbad09225ebe747995c3d399d2cf1e263cbb1e8/apps/console/package.json) |
| Everything else in the old implementation | Start with a blank slate for code, file layout, DB schema and migrations, API and plugin contracts, permission model, auth flows, tests, docs, build/deploy configuration and UI assets. A feature on either old branch creates no implementation or compatibility obligation. |

**Independent product requirements.** The new platform is API-first, runs without Kubernetes, offers strictly typed plugin contracts, serves gRPC, REST, WebSocket and MCP natively and generates reference documentation. Trusted native modules and privately installed gRPC providers serve different deployment needs. These requirements come from the owner's current product design.

**First persistence decision.** A Rust Core with a native PostgreSQL adapter is a working design. Exercise one business transaction that accepts a resource, reserves quota, records the operation and enqueues its event in one commit. For a direct-SQL design, evaluate `tokio-postgres` with a bounded pool and fresh migrations. Select an ORM such as SeaORM only if it simplifies this design sufficiently to justify its model and dependencies. A brief decision with a working transaction and a rollback/retry test is sufficient. The previous use of an ORM carries no weight in the choice. Maintain one selected driver for the first implementation.

**Evidence.** The previous review inspected `main` at `c151a088ba5705feaff7d6270d8f6dd7ae0110fb` and `dev` at `2cbad09225ebe747995c3d399d2cf1e263cbb1e8`. The diff establishes provenance for section 3. Keep existing history, notices and any live resources intact. A future migration or cutover is a separate undertaking. [Branch comparison](https://github.com/spitzli/cloud/compare/c151a088ba5705feaff7d6270d8f6dd7ae0110fb...2cbad09225ebe747995c3d399d2cf1e263cbb1e8)

## 3. Contributor performance register

Fifteen dev-only commits are attributed to GitHub account `lejyfps`. Eleven introduce performance concepts and four document or correct them. The remaining dev-only commit is by `NewtTheWolf`. [Immutable comparison](https://github.com/spitzli/cloud/compare/c151a088ba5705feaff7d6270d8f6dd7ae0110fb...2cbad09225ebe747995c3d399d2cf1e263cbb1e8) · [PR 109 history](https://github.com/spitzli/cloud/pull/109/commits)

PR 108 supplied an open review checklist and was merged into `main`. Its text documents review questions. The ledger below comes from individual commit diffs on `dev`. Credit `lejyfps` in the performance design record wherever a concept is adopted. Reimplement from a problem statement with original tests and benchmarks. Every measurement below is an acceptance experiment for the new implementation. Existing timing constants and reported old resource counts are historical context. [PR 108](https://github.com/spitzli/cloud/pull/108)

| Concept credited to `lejyfps` | Greenfield application and test | Source |
|---|---|---|
| Shared, bounded PostgreSQL pools | Pool per equivalent target, role and security context. Validate configured minima/maxima before integer conversion. Register many providers and verify a bounded connection count, queue time and isolation between SQL roles under load. | [Implementation concept](https://github.com/spitzli/cloud/commit/9351f7106e07667ae01b08e91f49403c354109bb), [config docs](https://github.com/spitzli/cloud/commit/446d685e2e512d6fb431805c54e23ad5598377bf), [limit correction](https://github.com/spitzli/cloud/commit/81a41c9345457fe904666354ef102413e6da7ba5), [test follow-up](https://github.com/spitzli/cloud/commit/ec7328ed53fd00c1d7b3f9d06a98c4fc9c624cca) |
| Security-aware connection reuse | Bound the client cache. Partition by authority, pinned addresses, trust/TLS policy and relevant credential revision. Keep each request deadline independent. Measure cold/warm handshakes and verify trust changes invalidate reuse. | [Provider HTTP](https://github.com/spitzli/cloud/commit/363749b4b37e8360d449f0334a4791ef475edb11) |
| Adaptive readiness and deletion polling | Cap polling delay by remaining deadline and respond promptly to cancellation. Keep authorization/lease heartbeat cadence independent. Measure provider requests per operation against time to detect completion. | [Agent polling](https://github.com/spitzli/cloud/commit/738c9caccc751155bf1c09a8f5fada83c647f6a1), [test refinement](https://github.com/spitzli/cloud/commit/6d792d6fae97c02eb3a70529d662c0255877ef1e) |
| Adaptive idle queue polling | Back off during idle periods and reset after useful work. Compare idle DB queries with wake-up latency on the first new job. Use a wake-up signal where available and retain durable recovery. | [Account mail worker](https://github.com/spitzli/cloud/commit/4189b9599ceb40ffe368d8c5a36a5ab339142adb) |
| Isolate blocking verification from async workers | Offload blocking filesystem/digest work to a bounded blocking pool when a provider needs it. Preserve artifact verification. Measure unrelated RPC tail latency under concurrent verification and test failed integrity validation. | [Helm verification](https://github.com/spitzli/cloud/commit/33f182660660fce322deb507c4dc2b01ce22a0c8) |
| Bound simultaneous body buffering | Acquire admission capacity before large allocations. Share one deadline across waiting and reading. Test peak RSS, backpressure and fairness with slow clients. Mail integration is optional. | [SMTP policy body processing](https://github.com/spitzli/cloud/commit/e111946d7f13053b1fc4fa0a0429cdc1a967a396) |
| Bounded reuse of session-scoped access inspections | Only for a future database gateway if the product's explicit revocation window allows it. Preserve per-call cancellation/expiry, isolate by session/authority, test revocation lag under concurrent calls. Start with fresh authorization for privileged Core and MCP operations. | [Gateway inspection](https://github.com/spitzli/cloud/commit/090740cadca98a5ffcb573a25935d0bd2478733e) |
| Release compiler profile experiment | A/B test a single codegen unit against the baseline for release size, throughput and compile time. Preserve panic semantics expected by trusted in-process providers where supported. Select using new evidence. | [Cargo profile](https://github.com/spitzli/cloud/commit/07dc2e2aaf21cb4c0a1f5e063c334b5cd22ca3c0) |
| Process-local caching of public CMS reads | When the website enters scope, coalesce in-flight reads, evict failures, invalidate after committed writes, bound per-replica staleness. Test concurrent updates, language/content variation and two website instances. | [Landing lookup](https://github.com/spitzli/cloud/commit/4050879dac4c03fd684e9d66dd8e792fa5be5c7d), [invalidation follow-up](https://github.com/spitzli/cloud/commit/6d792d6fae97c02eb3a70529d662c0255877ef1e) |
| Lazy loading occasional Console routes | Hand the web developer use cases for code splitting. Compare initial transferred JS and first navigation latency before adopting. | [Console routes](https://github.com/spitzli/cloud/commit/503e525f27c5ed5411369dfa58a725dbc7a4442e) |
| Build-time static asset compression | For static documentation or later Console builds, negotiate precompressed Brotli/gzip/identity variants and test representation correctness, byte size and cache variation. Treat dynamic authenticated outputs as a separate policy. | [Static assets](https://github.com/spitzli/cloud/commit/ba40112a088485f477de47517c5ed87971c3f6da) |

Record each applicable experiment with workload, baseline, change, instrumentation, sample counts, cold/warm condition, errors, p50/p95/p99 and resource cost. Compare results on the same machine and security configuration. Log the outcome as adopted, deferred or rejected with a reason. Keep UI and product-specific concepts in their own delivery phase. No legacy or greenfield performance benchmarks were executed in preparing this plan.

## 4. Architecture and repository layout

Installation-wide settings, storage placement policies and extension UI
follow [the installation configuration ADR](adr/0004-installation-config-and-extension-ui.md).

The execution path for a command is transport → decoder and authenticated principal → typed application command → authorization and durable transaction → worker → assigned provider. Reads go through the same tenant and policy checks and can return current state directly. A local native provider is a direct Rust call. A remote call goes through a provider client with its own service identity. A public gRPC call to the Core and an outbound gRPC call to a provider occupy different trust boundaries.

| Owner | Data or behavior owned |
|---|---|
| Core | Canonical principals, organizations/workspaces and projects, memberships, authorization, resources and generations, ownership, offerings and quotas, operation IDs, placement, audit, outbox and secret references. |
| Authentication provider | Owns login, MFA, identity-provider sessions and token issuance. Zitadel is the first deployment of this role. Section 8.3 defines how the Core can trust additional provider instances. |
| Identity integration (Rust Core) | Owns the trusted issuer registry, validates access tokens for the intended API and maps a verified issuer and subject to a stable internal principal. Every public transport uses that identity. |
| IAM (Rust Core, crate `iam`) | Owns resource permissions, role bindings, policies and their enforcement. All builds include this module. Cedar is the planned in-process evaluator, subject to the proof of concept in section 8.1. |
| Provider instance | Credentials for one target, advertised contract versions and operator grants, idempotent execution, observations and provider-specific external identifiers. Multiple instances of one implementation can serve different clusters, accounts or regions. |
| Product module | Typed public commands, results and events, provisioning requirements, documented failure semantics. A product may call several providers. A payment processor, a VM provider and a database operator each have distinct capabilities. |
| Transport adapters | Decode, authenticate the connection/request, validate the negotiated version, call the same use case, project status and events into the protocol. Business rules and authorization live in a shared application service. |
| Composition root | Choose native features at build time, register configured providers at boot, choose listeners and secrets. The minimal Core process runs the server and worker against PostgreSQL. Authenticated use requires a configured external issuer. Independent worker process is a deployment choice. |

The IAM workspace member lives at `crates/iam/Cargo.toml`. Set `name = "iam"` under `[package]`, import it as `iam`, and run its suite with `cargo test --locked -p iam`. Use the short-name convention throughout the `cloud` workspace. Public protocol names retain their versioned namespaces for compatibility.

The remaining layout is illustrative. Create directories as working slices need them.

```text
contracts/
  platform/v1/                  # resource, operations, discovery, events
  capabilities/container/v1/    # provider contracts; separate audience
  bindings/v1/                  # typed exposure/operation metadata schema
crates/
  domain/                       # IDs, value objects, invariants
  application/                  # resource workflows, IAM enforcement, ports
  identity-oidc/                # access-token validation and principal mapping
  iam/                          # Cargo package iam, mandatory native Cedar evaluation
  storage-postgres/             # selected driver, new migrations and transactional outbox
  plugin-sdk/                   # Rust authoring traits and helpers over typed contracts
  plugin-runtime/               # registration, grants, versions, placement
  transports/                   # public grpc, rest, ws, mcp modules or crates
  provider-client/              # private typed clients / boundary mapping
apps/server/                    # composition root + worker entry point
providers/                      # first-party modules; Docker etc. as required
tools/contracts/                # pinned generators, checks, reference builders
packages/client/                # maintained TypeScript SDK and generated bindings
examples/remote-provider/       # independently buildable example
docs/                           # authored guides + generated, renderer-independent reference
tests/                          # integration, transport, extension and failure fixtures
```

Vendor dependencies terminate at adapters. Keep database rows, public wire messages and validated domain objects distinct. Use newtypes for identities and normalized values and explicit fallible conversions at boundaries. A minimal build must start with compute and billing disabled. Test its dependency tree for absent vendor SDKs and its runtime for no sockets/tasks from disabled providers. PostgreSQL persists platform state independently of any managed-database product.

### 4.1 Module and service boundaries

Start with a modular monolith. Keep resource commands, workspace membership, IAM, and operation state together in the Core transaction boundary. Give identity provisioning, Git integrations, builds and reporting, workload providers, domain provisioning, and billing explicit application interfaces. Each module owns its data access and writes through its own repository. Modules can share a PostgreSQL deployment and call each other in-process through typed interfaces. Keep the existing separate worker entry points where they isolate credentials or execution.

Use the durable job queue and outbox for work that crosses that transaction boundary. Persist intent, operation state and the outbox entry together before dispatch. Consumers handle retries and duplicate delivery with stable IDs, bounded attempts and reconciliation. Propagate project, actor and operation IDs for authorization, correlation and audit. When an interface becomes a private network contract, authenticate the calling service and scope its credentials to the resources and actions it needs.

Extract a service when it needs independent scaling, stronger credential isolation, an independent release cycle, or a smaller failure domain. Run untrusted builds in a separate isolation boundary from the start. Give an extracted service ownership of its writes and migrate data deliberately. Keep Core IAM at the point that accepts resource commands, preserve the public API and SDK, and qualify the new transport with the same conformance and failure tests.

## 5. The typed plugin contract

### 5.1 One authoring model

Use versioned Protobuf packages for named public and provider services, messages, error details and event variants. A small schema-validated binding manifest or Protobuf method options supply the facts Protobuf does not express: visibility, HTTP binding, WebSocket operation, MCP tool or resource, permission, idempotency, effect, async receipt, stream shape, examples and deprecation. Pick **one** representation for these annotations in M1. Key them by fully qualified service and method. Validate type references against the descriptor set. Prefer standard HTTP annotations and existing upstream generators where they fit. Keep the additional generators limited to projections missing from maintained tools.

Each operation needs a stable logical ID, a named input and output, version, documented invariants, typed failure variants, access scope, event/resume semantics where applicable, and a complete exposure declaration. Contracts cover provider configuration, secret-reference fields, manifest and capability negotiation, invocations, jobs, observations, events, host callbacks and cancellation. A typed envelope carrying an untyped product payload defeats this requirement. The general SDK must offer concrete methods for an installed contract. Disallow unbounded `Any`, `Struct`, `serde_json::Value`, arbitrary action strings or JSON bytes as business payloads. Approve bounded extension points individually with a type reference, validation, size limits and version. A schema-validated representation stored internally may be serialized dynamically at the host boundary.

Illustrative public contract fragment (separate generated namespaces exist for provider methods):

```proto
syntax = "proto3";
package spitzli.apps.v1;

message ProjectId { string value = 1; }
message AppId { string value = 1; }
message OperationId { string value = 1; }
message ContainerImage { string digest_ref = 1; }
message CreateAppRequest {
  ProjectId project = 1;
  string name = 2;
  ContainerImage image = 3;
  optional uint32 replicas = 4;
}
message CreateAppAccepted {
  AppId app = 1;
  OperationId operation = 2;
}
service Apps {
  rpc CreateApp(CreateAppRequest) returns (CreateAppAccepted);
}
```

The compiler generates structural types. Validate required message presence, ID syntax, image digest, ranges and sizes at ingress. Fallible conversion yields a validated Rust command with non-optional IDs and suitable newtypes. TypeScript gets typed constructors or branded IDs plus runtime validators for untrusted JSON. Authenticated identity and grants come from the server. A plugin that accepts `ProjectId` never gets to assert project membership.

Example binding for the method above, shown as a normalized design record. The code generator must type-check input/output and error references and reject any missing public binding.

| Attribute | Value for this operation |
|---|---|
| Stable ID and scope | `spitzli.apps.v1.Apps.CreateApp`, project-scoped `apps.create`, mutating, idempotency key required |
| REST | `POST /v1/projects/{project_id}/apps`. Explicit mapping `project_id → project.value`. Body contains name, image and optional replicas. Reject conflicting identities |
| gRPC | `/spitzli.apps.v1.Apps/CreateApp`. Generated client and service. Key in metadata |
| WebSocket | Versioned command `apps.v1.create`, request correlation ID and idempotency key on envelope, typed result `CreateAppAccepted` |
| MCP | `apps_v1_create`, generated input/output JSON Schemas, typed operation receipt. Command metadata carries the stable mutation key in a documented schema field |
| Failures | Unauthorized principal, forbidden grant, invalid field, quota exhausted, conflicting idempotency key, offering unavailable. Each maps from the same error catalog |

Evolve records additively with explicit field presence. Reserve deleted numbers/names. Set enum zero values intentionally and handle unknown values. Define clearing separately from omission (e.g. field masks or a typed update union). Define canonical JSON and conversion for int64/uint64, enums, bytes, timestamps, durations, lists, nullability and errors. Test JSON field names and enum names for stability as well as Protobuf tags. Signatures, hashes and idempotency cannot depend on unordered maps or incidental serialization. Generate the SDK bindings with a pinned toolchain, compile representative downstream Rust and TypeScript consumers against the supported SDK imports, and run at least one independent remote client in a second ecosystem.

### 5.2 Installed extensions and native providers

An operator installs a versioned bundle with the publisher and artifact digest, descriptor set including source information and imports, binding descriptors, examples, permission requests, configuration type and compatibility range. Instance configuration pins endpoint, identity, scope, credentials by reference and region. Eligible instances must satisfy the offering's exact capability and placement constraints. Plugins declare namespaced resource types and actions. During registration the Core validates these declarations against the IAM schema and permission catalog. Activation publishes the approved schema and routes together. Operator grants bound what the provider instance can execute. The caller also needs a matching Cloud IAM grant. Unknown actions are denied.

- **Known capability, new provider.** A second independently built implementation of the same provider service registers through the SDK. Existing SDK consumers keep their public business methods. The Core chooses and pins an instance. Native and remote editions of the same provider must pass one semantic suite.
- **New product type at runtime.** Publish a new namespaced service, config, errors, events and generated typed bindings in an independently versioned extension bundle. The extension uses the shared SDK runtime and can add its own language-specific helpers. Clients compiled with that package get concrete static types. A previously compiled generic host or explorer can validate the new types only against their runtime descriptors. This distinction makes independently shipped plugins and static SDKs compatible.
- **Executable gRPC routing.** Registration must install an actual authorized handler for each advertised `/package.Service/Method`. Generated Rust gRPC services suffice for contracts compiled into the distribution. For a previously unknown service, build a bounded descriptor-aware dispatcher at the gRPC ingress. Resolve only approved routes, decode against the pinned schema, authorize, then dispatch to the registered handler through the common use-case path. Reflection lists only services backed by a working handler. Enforce type/size limits before forwarding. Prove that a generated third-party client reaches an extension after installation without rebuilding the Core. If a method shape is still unsupported, refuse registration of that shape and track it explicitly.
- **Governance.** Validate namespace ownership, route/topic/tool name collisions, unsupported schema features, malformed or oversized bundles, missing permission grants and protocol compatibility before activation. Make registration atomic across all transports and the runtime catalog. Pin the contract version per resource/operation. On upgrades keep old references usable until migration is proven. Draining blocks new placements while allowing observation, recovery and deletion. Reject unsafe removal with live references. Never register external callbacks, credentials or internal worker methods as public commands.

## 6. Four native interfaces

**Public contract.** A released customer or operator command/query must be callable on all four surfaces within its audience. Plugins expose those public capabilities through the platform even when their provider runs behind a single gRPC connection. Shared authorization, consistency, quota, error classification, audit and idempotency apply to every ingress. Each adapter calls the application service directly. Transport-specific features have explicit projections and contract tests. A health probe, WebSocket ping or private lease renewal has its own protocol/audience entry. Discovery and docs should be accurate about these distinctions.

**Provider contract.** Local Rust and remote gRPC are the first execution modes. Keep registration extensible for private REST, WebSocket and MCP provider bindings if operators request them. An instance selects one supported binding. Generate both server shim and typed Core-side client for advertised modes. Route through the private provider policy, give each provider its own scoped identity. Host-initiated ensure/observe/delete can use ordinary request/reply over each, and an accepted operation can be polled durably. No blanket inbound callback rights or mandatory four-listener deployment. The optional M5b work package contains the acceptance test for private transport interchangeability. Public four-protocol coverage is mandatory earlier.

| Surface | Wire behavior the agent implements | Evidence required |
|---|---|---|
| Native gRPC | HTTP/2, binary Protobuf, named services/methods, typed status details, deadlines, cancellation and backpressure. Unary for commands, server streaming for watches. Support client/bidirectional streams when declared and exercised by an operation. Supply versioned protos and descriptors. Reflection configurable by audience. | Generated client and grpcurl invoke a real service. Test proxy path with trailers, a typed failure and slow stream consumption. Adapter works with REST listener disabled. |
| Native REST | HTTP handlers with resource URLs, correct verbs/media types, pagination/cursor, auth, idempotency header, conditional update, async receipt and `Location`. Return documented Problem Details plus stable domain code and safe details. Pollable operation/history endpoint. REST streaming uses SSE where explicitly declared. | Independent HTTP client and curl examples cover accepted, completed, forbidden, conflict, stale update, pagination and replay. REST works with gRPC public listener disabled. |
| Native WebSocket | Authenticate upgrade or use a short-lived one-use ticket for browser clients. Origin validation for browser credentials, versioned negotiated subprotocol. Typed commands, queries, replies, errors and subscriptions. Correlation ID ≠ durable operation ID ≠ event cursor. Enforce limits, backpressure, cancellation, keepalive and revocation on established sockets. | A real socket client performs create/get, subscribes, reconnects and resumes. Test expiry, reordered responses, gaps and slow consumers. Receiving notifications alone is insufficient. |
| Native MCP | Rust MCP server using an SDK verified against the selected protocol revision. Support remote Streamable HTTP and local stdio. Reserved stdout for protocol. Generate tools and typed results, publish readable resources/templates where appropriate. Provide version, capabilities and permission-aware discovery. | Independent client lists authorized tools, reads a resource, invokes a mutation, receives `structuredContent` matching `outputSchema`, observes durable completion and handles tool failure. Test each advertised transport/version. |

MCP baseline for this review is the official revision **2026-07-28**. It uses per-request version and capability metadata and `server/discover`. The HTTP binding also conveys protocol version in headers. Implement the chosen revision's exact binding requirements, per-request metadata and authorization. If the web developer or a target MCP host needs the 2025-11-25 session/initialize protocol, declare that as a separately tested version profile. Run an interoperability spike before freezing crate pins. A dependency appearing in the legacy manifest is not a conformance test. A stable operation receipt plus get/events works without a client supporting optional task or notification extensions. Keep MCP protocol errors distinct from tool-level execution errors. For remote MCP the Core publishes protected-resource metadata and validates access tokens for the MCP resource. Test discovery, client onboarding and audience binding end to end against the deployed Zitadel version and a target MCP client. Use scoped credentials for local stdio. For delegated calls, the permitted operation must fall within both the client’s token scope and the user’s current Cloud IAM permissions. Filter discovery by grants, independently authorize every invocation, and treat tool descriptions/annotations as untrusted descriptive data.

**Streams are an application design decision.** Operation events have ordered cursors per authorized stream and stable event IDs. gRPC/WS clients can subscribe, REST offers bounded replay pages and optionally SSE, and MCP clients can fetch changes through a typed tool or readable resource. Client input streams with no faithful request/response equivalent use documented chunk/handle APIs if they are a required public feature. Store artifacts separately and issue short-lived scoped references. For out-of-retention cursors, return a typed expiry/gap and a snapshot recovery path. Terminal results are durable after a dropped socket or cancelled request. Do not advertise exactly-once stream delivery.

| Domain outcome | REST | gRPC | WebSocket | MCP |
|---|---|---|---|---|
| Create accepted | 202, receipt, Location | OK + typed receipt | correlated result, same receipt | tool success, structured receipt |
| Invalid replica count | 400, field violation | INVALID_ARGUMENT + typed details | typed input error + field path | schema/parameter or tool validation error according to failure layer |
| Reused key with different intent | 409, stable conflict code | ALREADY_EXISTS + conflict detail (chosen convention) | conflict + correlation ID | tool error with stable conflict code |
| Cross-project access | common visibility policy, 403 or concealed 404 as specified | equivalent permission/visibility result | same policy including replay | filtered discovery and independently rejected direct call |
| Upstream timeout after durable acceptance | get operation. May be pending/unknown | same durable state | receipt/status after reconnect | get-operation tool or resource |

The four listeners may share runtime and database. Listener layout and TLS termination are deployment choices. Avoid a loopback REST hop between the protocol servers. For a generic extension already implemented as a remote plugin, a single outbound call into that provider is expected. Benchmark native calls, same-host RPC and cross-node RPC separately from provider-side work.

## 7. Automatic reference documentation and SDK delivery

Make documentation a build output of the same contracts that register handlers. Pin the generator versions in a reproducible toolchain. Compile a descriptor set including imported messages, custom options and source comments. Resolve bindings and approved schemas into a validated operation catalog. Emit the artifacts below and a manifest containing version, source revision, artifact digests and supported protocol profiles. Every command in the first release has at least one executable synthetic example. Authors supply semantics, clear descriptions and examples at the declaration. Generators carry those into every reference.

| Source | Deliverables and validation |
|---|---|
| Public services, ACLs, errors and binding definitions | Versioned OpenAPI 3.1.x for REST, parameter/body mappings, auth scopes, Problem Details, pagination, async receipts, retry policy and deprecations. Keep an explicit dialect and toolchain pin. |
| gRPC definitions and comments | Downloadable source protos and descriptor set, service/method and message reference, stream direction, metadata, status/error details, example grpcurl commands and generated stubs. Reflection is optional operational discovery. |
| WebSocket commands and events | AsyncAPI 3.x catalog with channel, negotiated subprotocol, send/receive operations, message correlation, reply/error variants, subscribe/resume flows, cursor expiry and close codes. Generate typed TS unions, event validators and an example session. |
| MCP bindings | Tool names, descriptions, input/output JSON Schemas, typed results and errors, resources/templates, protocol revisions, authorization and sample discovery/invocations. Produce an offline catalog plus a live permission-scoped catalog. |
| Plugin contracts | Provider lifecycle, service APIs, typed config and secret references, grants, versions, methods/events, host callbacks, runtime vs build-time installation, SDK examples and conformance harness. New public extensions supply their own generated downloadable contract bundle. |
| Runtime declarations | Configuration keys, env vars, required/default values, precedence, units, secret classification, Cargo features, CLI subcommands/options/exit codes, metrics names/units, event and audit names, domain errors, roles/scopes and compatibility tables. Link migrations/upgrade notes to the relevant release. |
| SDKs and handoff | Ship the reviewed TypeScript client with generated wire types, runtime validators and a browser WebSocket binding. Document the REST projection with OpenAPI and runnable HTTP examples. Supply Rust API docs, native gRPC stubs for a supported environment and MCP examples. Compile and run hand-authored examples against supported public imports. Generate an English developer reference from the contract bundle. Select a renderer independently. Keep artifacts usable offline and by tools. |

Static release docs describe the distributable feature set. Authenticated runtime discovery reflects this installation, registered version, enabled provider and caller grants. Do not leak private plugin names, provider endpoints, tenant IDs or credentials in public docs, reflection or examples. Mark disabled/unavailable offerings accurately. The product web developer uses the bundle and local sandbox without running the CMS or waiting for infrastructure.

**Owner-written documentation still matters.** Installation, recovery, trust model, limitations, operational tradeoffs and migration guides require authored explanation. Test their examples in CI and link them to generated references. Auto-generating those claims from a type signature would overstate what the contract proves.

**Release gate.** Generate twice from clean inputs, compare digests, validate OpenAPI, AsyncAPI, protobuf and JSON Schema, build the rendered reference, check links and compare published artifacts to the last released baseline. Fail on missing operation bindings, undocumented public errors/permissions/config, exposed private methods, stale generated files, empty descriptions, duplicate names or registration without a handler. Compare actual endpoints, descriptors, WS handshake/dispatch and MCP discovery with the generated catalog in a real running server. Run doc examples, compile SDK usage and retain the rendered references as CI artifacts. Exercise both default and minimal/selected-plugin installations. A revision that is documented but not routable fails conformance.

### 7.1 SDK design and maintenance

Every first-party SDK combines contract-generated bindings with a small, hand-maintained public API. Each supported language has an idiomatic entry point. This rule applies to the customer client and the provider-authoring SDK.

| Maintainer | Owns |
|---|---|
| Contract and generator | Wire models for requests, results, events and errors, serialization, structural validators, operation bindings and low-level transport or provider stubs. Add a field or operation once in the versioned contract. Regeneration updates its bindings across supported languages. |
| Language SDK maintainers | Public imports and resource names, client configuration, credentials, idiomatic error handling and shared helpers for workflows such as paging or waiting for an operation. For the Rust provider SDK, maintain the native authoring traits and helpers that plugin authors implement. |
| Both, at the public boundary | Select and test generated types and methods that already read well in the target language. Re-export them through the supported entry point. Add a handwritten adapter when it simplifies a real use case. Ordinary endpoints need neither a second model nor a pass-through wrapper. |

For example, a TypeScript caller can create an app through `client.apps.create(input)` and await provisioning through `client.operations.wait(receipt.operation)`. These names illustrate the desired interface. The contract supplies the typed creation call and operation receipt. The shared wait helper polls the existing operation, handles terminal success or failure, and honors cancellation. Waiting never resubmits the create request.

Keep generator output in an owned directory separate from maintained source. Regenerate it from pinned inputs. Fix output defects in the contract, generator configuration or templates. Document the public import paths and review changes to their exported types and behavior for compatibility. An independently shipped plugin can add typed operations through its own generated bindings and the shared runtime without a release of the base SDK.

### 7.2 Recommended transports for first-party clients

Define product operations once in the versioned Protobuf contract with the bindings in section 5.1. Select the transport at client initialization so a caller can use the same resource methods, operation handles and typed errors across supported runtimes.

| Client | Recommended binding | Reason |
|---|---|---|
| Rust SDK, CLI and supported server runtimes | Native gRPC over HTTP/2 | Unary methods cover commands and queries. Server streams carry operation updates. Verify each advertised server runtime, including Node.js or Bun if offered, with its actual client. |
| Browser TypeScript SDK and Console | Secure WebSocket (WSS) | The existing typed WebSocket protocol handles commands, replies and live subscriptions on one connection. Keep native gRPC dependencies out of the browser bundle. |
| Scripts and third-party HTTP integrations | REST over HTTPS, described by OpenAPI | Call resource endpoints directly with standard HTTP tooling. Support the full public operation contract, including authorization, idempotency and error semantics. |
| MCP hosts | The remote HTTP or local stdio MCP profile from section 6 | Tools and resources are exposed through the MCP protocol for these clients. |

These are SDK defaults to validate in M1. All four public interfaces retain the release requirements in section 6. The private provider contract remains an independent choice. For a standalone HTTP call, REST avoids managing a persistent connection. For the Console, the benefit of WSS depends on reliable reconnection and replay. Prove both a command and a subscription in a real browser. Authenticate the socket as described in section 6, bound client buffers, and resume subscriptions from the last acknowledged event cursor. After an interrupted mutation, recover by operation ID or by retrying with the same idempotency key. Surface an uncertain outcome when neither is available. Do not silently resend the mutation on another transport.

## 8. Persistence, identity and reliable resource operations

Implement the transaction boundaries below using the persistence choice recorded in M0. Keep the selected driver behind the persistence adapter. Begin with organizations, projects, principals, issuer/subject bindings, team memberships, service-account principals, scoped role bindings, versioned policies, provider instances, capabilities, offerings, resources, operations/attempts, idempotency records, outbox events, an audit trail and secret references. Put tenant IDs in foreign keys and uniqueness scopes where applicable. A resource has a stable Core ID, owning project, offering revision, provider instance ID, desired and observed generation, state/conditions, external reference and timestamps. Enforce ownership changes and migrations explicitly. A provider outage marks observations stale. It cannot imply resource deletion.

1. **Accept.** Recheck live authorization before reading or returning an idempotency result. Scope a mutation key by tenant/project, stable actor or delegated application identity, logical operation and key. Equivalent credential methods for the same actor normalize to the same principal. Normalize validated input to one specified fingerprint across all four protocols. Include meaningful defaults and distinguish omitted vs explicitly cleared values where the contract requires it. Atomically persist desired state, operation, idempotency record, quota reservation and outbox/audit intent before returning the receipt. A duplicate intent returns the original result. A reused key with new intent returns a conflict. Define retention and key-expiry behavior.
2. **Apply.** A worker claims a due job with persisted lease, timeout, bounded attempts and fencing token. Commit claims before calling providers. Carry resource ID, operation ID, generation, scoped capability and provider instance. Provider `Ensure` converges on that identity and generation. `Observe` is read-only. Private conformance covers InspectCapabilities, ValidateConfig, Ensure, Observe and Delete with explicit typed outcomes and stable external references. Keep grants scoped to the assigned instance and generation. A provider can return an external operation handle. Keep transactions short and never hold privileged connections open while waiting on infrastructure.
3. **Recover.** After a lost acknowledgement or worker crash, reconcile by stable provider metadata, prior operation handle or provider idempotency key. Stale workers cannot commit over a newer lease/generation. Where an external operation cannot be identified safely, record `outcome_unknown` and expose a repair workflow. Avoid automatic repeated allocations or destructive guesses. A dropped client has no authority to cancel a durable order. A requested cancellation has its own audited terminal outcome.
4. **Observe.** Reconcile until the provider reports the desired generation and actual readiness, or persist a typed terminal cause. Domain events are emitted from an outbox, delivered at least once and deduplicated by event ID. Validate authorization when reading, subscribing and replaying. Expose operation status, attempt count, trace ID and redactable error code. Bound history and document resume retention.
5. **Delete or retire.** Serialize conflicting mutations, protect persistent data, define retention and release quota once the documented deletion condition is met. Drain, disable, credential rotation, full provider removal and resource migration are distinct operations. Continue management of existing references during drain. Operator actions that orphan resources require an explicit audited decision.

### 8.1 Identity, Cloud IAM and Cedar

**Identity binding.** The operator configures the trusted issuer profiles and expected audiences for each API under section 8.3. In the reference deployment Zitadel handles authentication. For a JWT access token, the Rust adapter verifies its signature against the selected issuer’s trusted keys and checks the exact issuer, token purpose, audience and validity period. Map the verified issuer and subject to a Core principal. Bootstrap the first operator with an explicit, one-time binding to that principal and audit the grant. Keep customer, operator, worker and provider credentials scoped to their own audiences and functions.

**Authorization on a concrete resource.** Spitzli IAM manages organizations, projects, teams, user and service-account principals, system roles and their scoped bindings in PostgreSQL. A resource belongs to a project and the project belongs to an organization. Before a use case reads protected data or issues a command, IAM loads the relevant bindings, resource ownership and policy revision. It calls the embedded Rust crate `cedar-policy` with the principal, action, resource and trusted context. The Core enforces the decision for REST, public gRPC, WebSocket and MCP, including lists, subscriptions, replays, discovery and provider dispatch. Keep the policy evaluator within the Core trust boundary. Record grant changes and audit privileged operations with the actor, scope and decision.

For example, a team with the deployment role in project A can invoke `apps.create` on project A. The same request for project B requires a grant there. On creation, use the existing target project as the authorization resource. Resolve ownership server-side for existing resources. Reject a request if its action is unknown, required authorization data cannot be loaded, Cedar reports an evaluation error, or the decision is Deny. Apply the same rule before returning a cached operation receipt. Ship system roles and scoped bindings first. Customer-authored policies and custom roles are later product features.

**Cedar proof of concept (M1).** Use two tenants, a team, a service account and a namespaced plugin action. Verify inherited project access and cross-tenant denial. Revoke a role binding and verify that the next protected call observes the change, including through another Core replica. Compare authorized paginated lists with individual decisions across tenant boundaries. Record query cost and latency on representative data. Register a new plugin action at runtime and verify that an existing grant does not silently acquire it. Record the results before committing to Cedar for production. The Core retains ownership and enforcement of IAM regardless of the evaluator result.

**Provider and transport security.** Validate network destinations, artifact identity, redirects and TLS trust when registering providers. Encrypt secrets at rest with recoverable separately protected keys. Exercise rotation and redaction tests. Protect browser cookies and state-changing requests. Write defensive access-control tests using synthetic tenants and predetermined disallowed operations. Native modules run with Core process privileges. Operators explicitly choose the trusted code included in their build.

### 8.2 TODO · Hosted identity provisioning and account management

Keep Zitadel's `Admin` organization as the instance default for operators.
Keep the shared product project and its OIDC clients under operator control.
Use `Cloud` as the common home organization for self-service accounts. Each
Zitadel account has one home organization. A Core organization is a workspace
and owns its projects and membership roles. A user can join multiple Core
workspaces. Address provider organizations by their immutable IDs.
Approved Staff keep their `Admin` identity when using the customer
application. They receive an ordinary personal workspace and join other
workspaces through Core IAM. Staff credentials remain scoped to the
operator application.

- [ ] **Register customers and create their personal workspace.** The Spitzli
  signup flow explicitly provisions ordinary accounts in `Cloud`. Grant the
  shared product project to `Cloud` and assign its minimal `user` product role
  before the first product login. After verified signup, ensure one personal
  default workspace per Core principal and grant that principal ownership.
  Reconcile repeated or interrupted signup without duplicating the account or
  workspace.
  The Console now starts hosted registration in the configured `Cloud`
  organization. Core requires verified email and the immutable home
  organization claim before ensuring the personal workspace and default
  project. The local wizard uses a separate Staff OIDC client for
  installation setup. Qualify the deployed clients, branded sign-up,
  email delivery and product project grants in staging.
- [x] **Manage invitations and membership for personal workspaces in Core.**
  The owner can invite a verified account, list active members and remove
  members. Invitations bind a role and confirmed email to a workspace and
  are consumed atomically. Existing users retain their own workspace.
  Removal blocks access in the affected workspace and invalidates earlier
  invitations. The permissions of unrelated workspaces remain available.
  The pilot supports `viewer` and `deployer` membership roles.
- [ ] **Qualify invitations for managed identity organizations.** Apply the
  workspace's managed login policy when accepting an invitation and when
  using the membership.
- [ ] **Provision managed identity organizations.** Use the Zitadel v2 API
  through the first-party identity adapter with a dedicated credential for
  customers who need their own SSO, policies or account administration. Store
  the optional Core workspace mapping to the provider instance and immutable
  organization ID. Several workspaces can use the same managed organization.
  Enforce the workspace's required login context when accepting invitations
  and authorizing access. Make provisioning and offboarding idempotent and
  auditable. [Zitadel organization API](https://zitadel.com/docs/reference/api/org/zitadel.org.v2.OrganizationService.AddOrganization)
- [ ] **Build account management into `console.spitzli.cloud`.** Provide
  Spitzli screens for onboarding and invitations, account and email settings,
  security settings such as MFA and passkeys, and active sessions.
  Show organization members and invitations under Spitzli's own IAM checks.
  Route identity changes through the supported provider flows, with privileged
  provider credentials held server-side.
- [ ] **Build a first-party Spitzli Login UI at `auth.spitzli.cloud`.** Serve
  the public OIDC issuer on the same origin. Route the login, consent and
  recovery pages to the Spitzli UI and keep Zitadel as the public OIDC
  issuer. For scoped MCP delegation, route the existing token endpoint
  through the Spitzli token bridge before it forwards to Zitadel.
  Complete authentication through Zitadel's session and authorization-request
  APIs server-side. The Console starts the authorization code flow with PKCE
  and receives the result on its registered callback. Keep Zitadel's built-in
  self-service and management console off the public customer path and
  restrict the management API to the services and operators that need it.
  Check direct URLs, redirects and links as part of acceptance so the proxy
  preserves supported OIDC flows, including MCP consent.
  [Zitadel custom login with OIDC](https://zitadel.com/docs/guides/integrate/login-ui/oidc-standard)
- [ ] **Verify the full customer flow.** Exercise self-service signup, managed
  login, repeated or interrupted provisioning, and account management. Test
  an existing user and a new user accepting invitations, wrong-email and
  replay rejection, and revocation from one of several workspaces.
  Verify that customers cannot land in Zitadel self-service or access its
  management routes from the public origin. Record actor, organization,
  request ID and outcome for privileged changes, with credentials and recovery
  codes excluded from logs and audit records.

### 8.3 Auth provider registry and migration

Separate the browser login screens, the provider that issues credentials, and
the Core principal and its IAM grants. The Spitzli Login UI can use Zitadel
sessions and OIDC today. A Spitzli-operated issuer can later implement the
same external trust contract as a dedicated service. It needs its own
credential store, session handling, key rotation, recovery and security
qualification. Keep password and passkey handling at that issuer boundary.
Keep each issuer tied to a stable subject namespace. If a new user store
uses different subjects, register a distinct issuer and link those
identities through the audited migration path.

| Provider | Planned integration |
|---|---|
| Zitadel | First qualified issuer. Implement account and organization operations through its management adapter. A workspace can use a federated identity routed through Zitadel when its login policy allows it. |
| Keycloak | Register a realm as its own OIDC issuer. Add an Admin REST adapter only for account operations Spitzli needs to manage. |
| WorkOS | Qualify Connect user tokens with explicit API and MCP resource audiences. AuthKit session tokens omit `aud` by default and need a separate, qualified login profile. Qualify organization and directory operations through a WorkOS adapter. |
| Other issuers | Add instances through the standard verification profile when their token and endpoint behavior meets the Core contract. Add management capabilities through a trusted adapter as needed. |
| Future Spitzli issuer | Register its production issuer with the same verification, audience, session and revocation tests as any other provider. |

[Zitadel APIs](https://zitadel.com/docs/apis/introduction) ·
[Keycloak endpoint discovery](https://www.keycloak.org/securing-apps/oidc-layers) ·
[WorkOS access token profiles](https://workos.com/docs/authkit/connect/token-claims)

**Trust registry.** An operator registers an instance with a stable Core ID,
adapter kind, exact issuer, allowed endpoint origins, token profiles,
resource audiences, credential references, capabilities and status. Bind a
login transaction to the selected instance and callback using state and PKCE,
and verify the expected issuer on return. Use a nonce when the login flow
consumes an ID token. For JWT access tokens, use the unverified issuer only to
look up an existing trust profile. Validate the signed token against that
profile and the target API or MCP audience before resolving a principal.
Require an approved asymmetric signing algorithm for the profile and a
bounded token lifetime. Reject ambiguous profiles and tokens with missing
or mismatched resource audiences. Discovery and JWKS requests use approved
HTTPS endpoints, with explicit pins for qualified cross-origin endpoints.
Ignore key URLs supplied by tokens. Cache keys by issuer and trust revision,
and rate-limit refreshes for unknown key IDs. For opaque tokens, qualify
an explicitly routed introspection profile whose provider can prove the
required token purpose, audience and active status.

**Account and workspace policy.** Keep account operations separate from
credential verification. Advertise supported operations such as signup,
recovery, organization provisioning and session revocation explicitly. The
Console offers the operations qualified for that adapter and instance. Store
the verified `(issuer, subject)` link to the Core principal. A managed workspace
can require an approved provider instance and immutable external organization
ID for the current login. Provider organization and role claims can constrain
entry under that policy. Core IAM remains the source of workspace membership
and resource permissions. Link a replacement account through proven control
of both identities or an audited operator recovery flow. Preserve the Core
principal and its memberships across that migration.

**Activation and removal.** Bootstrap the first profile from the existing
Zitadel configuration. Validate operator changes before publishing a
versioned registry revision. Support several active issuers in the same
Core and a separate default for starting new logins. Activate a validated
standard profile at runtime through configuration. Qualify adapter
code before deploying new vendor capabilities. Audit activation, key changes
and disablement. Keep a valid serving revision after an invalid update.
Ensure that replicas and open streams respect explicit disablement within
the revocation bounds in ADR 0001. Drain callbacks and sessions deliberately
when retiring an issuer.

**Qualification order.** Preserve the existing single-Zitadel flow first.
Test a second synthetic issuer with the same subject and key ID, using
different signing keys. Exercise path-based issuers in the Console, API and
MCP audience separation, disabled profiles across replicas, callback binding,
explicit identity linking and cross-workspace denial. Verify that unknown
issuers trigger zero discovery requests. Then qualify a real Keycloak realm
and WorkOS environment individually before advertising support. Test each
account management capability independently of sign-in.

## 9. Hosted deployment and product boundaries

| Product or deployment | Implemented by | Acceptance before offering it |
|---|---|---|
| Core on a Linux host | Rust server, worker, PostgreSQL and a configured external OIDC issuer for login. Provide a binary and Compose profile. Add Helm as an optional deployment. | Starts with no Kubernetes, billing or infrastructure SDKs. Two tenants can authenticate and see only their authorized objects. DB, key and configuration recovery tested. |
| Container hosting | Possible adapters include an isolated Docker daemon for a standalone installation and RKE2/Kubernetes for Spitzli hosting. Consider an optional first-party Rancher provider for Spitzli-operated clusters. | Deploy an OCI image by digest, reconcile update and health, enforce constraints, delete safely. Workload operations use the standard Kubernetes API. Deduplicate provider effects after restart. |
| Git deployments | Independent build provider, isolated build environment, registry and compute provider. | Pin exact input commit and output digest, separate build completion from deployment health, bound resources, clean up credentials. Build artifacts use data-plane storage. |
| Managed databases | A PostgreSQL product using CloudNativePG or another configured backend. Customer-operated databases are ordinary workloads with their own ownership/support model. | Create, rotate credentials, make an external backup, restore to a fresh resource and connect to verified data. Test failover only for plans advertising it. State measured RPO/RTO separately. |
| VMs | Capability for VM lifecycle, disk, network and placement. Proxmox and VMware are candidates for separately shipped official providers. A private hypervisor can implement the same typed capability as an external gRPC service without a Core rebuild, fork or upstream pull request. | Add a true VM provider with a typed SDK and no product-specific Core changes. Test import/adoption separately from create and delete. |
| Managed Kubernetes | Machine provisioner and Rancher/RKE2 cluster product with a dedicated customer API endpoint and access. | Track every machine across partial failures, verify credentials, upgrades, tenant-scoped access and cleanup. Keep customer cluster-admin separate from shared app hosting. |
| Billing | Free/private mode, optional entitlements and commercial integration. Stripe is the first billing and payments provider. Lexware Office is the first invoicing and accounting provider. See [the billing backlog](#billing-and-invoicing-todo). | Finite quotas work while billing is disabled. Use sandbox webhooks, deduplicate usage and handle out-of-order events. Use currency-aware amounts. Billing failure must obey explicit retention policy. |

For Spitzli's own deployment, the prior hardware discussion is a reference profile: one Core server, one build server and initially two customer nodes or later three. Candidate per-node resources are 6 vCPU, 24 GB RAM and 300 GB NVMe. Independent RKE2, Cilium, Traefik, Longhorn, Rancher and an S3-compatible backup destination are choices for this profile. No assumed VPS vendor. Reachability via each of three public IPs depends on the ingress and routing configuration. Decide MetalLB from the actual provider network. Core operation does not depend on a particular ingress or CNI.

For Spitzli-operated shared hosting clusters, an optional first-party Rancher provider can use the typed provider contract. Rancher handles supported cluster lifecycle tasks such as registration, health monitoring and upgrades. The provider can use the Rancher management API for cluster operations and the downstream Kubernetes API for app deployment and observation, directly or through Rancher's proxy. Kubernetes handles pod scheduling and workload reconciliation. Spitzli Core owns customer permissions, quotas, orders and their status. Shared hosting and dedicated customer clusters remain separate product scopes. Consider this integration when planning hosted container operations. The initial milestones retain their existing scope, and M4 still proves real provisioning without Kubernetes.

In Spitzli’s hosted profile, deploy Zitadel and Warpgate as infrastructure on the RKE2 Core management cluster. Warpgate authenticates infrastructure operators through Zitadel and controls administrative access to selected targets. Customer Cloud IAM roles confer permissions only on cloud resources. Maintain a tested operator recovery path outside the cluster that works during a cluster or Zitadel outage.

One RKE2 server plus a worker has one control-plane failure point. Three server-role members spread over independent hosts can tolerate one etcd member loss. App replicas, reachable ingress, N–1 capacity and storage are separate conditions. For managed PostgreSQL choose replication intentionally: an HA topology may put independent database replicas on local NVMe. A single database instance on a replicated block volume has restart/reattach semantics. Keep useful recovery points off-cluster and test them. Define isolation for untrusted customer compute and builds separately from trusted managed DBs and control-plane services. Use a validated sandbox or separate nodes/VMs according to the threat model. Decide public workload admission and HA only after these properties have been tested. The API conformance milestones need none of this hardware.

### Billing and invoicing TODO

- [ ] **Define the Core contract.** Keep plan, quota and entitlement decisions
  in Core. Define typed interfaces for billing and for invoicing and accounting.
  The current extension contract supports a project-scoped unary read.
  Checkout, provider events and invoice writes need explicit authorization,
  durable processing and audit attribution.
- [ ] **Start billing with Stripe.** Qualify one workspace plan using
  Stripe Checkout and subscriptions in test mode. Verify signed webhooks,
  repeated and out-of-order events, and reconciliation after an uncertain
  result. Carry a request or event ID through logs and audit records.
  [Stripe subscriptions](https://docs.stripe.com/billing/subscriptions/build-subscriptions)
- [ ] **Start invoicing and accounting with Lexware Office.** Define the
  invoice issuer for the pilot before integration. Decide whether Lexware
  issues the invoice or imports a document issued in the payment flow.
  Test retries against one durable invoice reference and reconcile payment
  and cancellation before enabling real billing.
  [Lexware invoice API](https://developers.lexware.io/docs/#invoices-endpoint)

### Kubernetes batch admission proposal

Kueue is an optional infrastructure candidate. Production adoption is
deferred until a native batch workload and a measured admission requirement
exist. Evaluate native Kubernetes Jobs with ResourceQuota as the baseline.
The Kubernetes provider can own Job and admission integration while Core
keeps IAM, entitlements, durable intent, cancellation and usage. Evaluate a
second build backend that runs BuildKit in isolated Jobs on dedicated nodes.
Qualify it against the existing KVM build path before using it as a candidate
for measuring Kueue admission under contention.
[Evaluation and proposed ADR](adr/0002-kueue-batch-admission.md)

### Customer support TODO

Chatwoot is the first opt-in support provider. Select its adapter through
server configuration. Keep the typed support contract and authorization in
Core and the integration in `providers/chatwoot`. Start authenticated
personal chat from the Console after Infra qualifies the pinned private
instance and the account session path is available. Core authorizes the
launch for its canonical principal. The adapter signs the widget identity
and Chatwoot owns the conversation and agent workflow. Workspace
conversation access and a native support portal are separate phases.
[Customer support ADR](adr/0003-customer-support-provider.md)

### Managed customer files

Customers sign in to the Spitzli Console through Zitadel and use the Core file
API. Core authorizes every operation against the workspace and storage area.
Its audit records the acting principal, workspace, area, operation, outcome
and request ID. Core resolves placement from its own records and transfers
files with bounded concurrency, memory and time.

The provisioning worker reconciles one isolated technical account and root per
Storage Box area, or scoped credentials and a prefix for an S3 area. Persist the
workspace, immutable area ID, backend ID, assigned root or prefix, quota and a
credential reference. Worker credentials manage accounts and keys. Runtime
credentials grant file access within one area. Verify SFTP host keys and
server-enforced account isolation, including symlinks. Count pending uploads
against Core quota and reconcile failed or interrupted writes through the worker.

| Medium | Proposed use |
|---|---|
| Storage Boxes | Direct Core SFTP through Apache OpenDAL. Each area stays on its assigned box. A change of box requires a separately approved and verified migration. |
| S3-compatible primary buckets | Apache OpenDAL for Core file transfers. An explicitly qualified endpoint can also accept short-lived signed GET and single-object PUT requests. |
| Existing Backblaze B2 recovery buckets | Infrastructure recovery with separate credentials and lifecycle. |
| Node-local NVMe | Database replicas, bounded upload staging and disposable cache. Core acknowledges a file after its assigned backend commits it. |

For a qualified S3 area, Core allocates the opaque object key and reserves bytes
before issuing a PUT that signs the length and requires atomic creation.
Completion checks ownership and the expected object on the assigned backend.
The worker cleans abandoned objects after expiry and the measured ingress
drain. Qualify browser CORS, retry behavior, version cleanup and late arrivals.
Scope any future B2 primary area independently from infrastructure recovery.
Storage Box file contents stay on their box.

Before opening customer routes, exercise the Core and worker with synthetic
data on the intended backends. Verify workspace and area isolation,
cross-account key denial, quota, safe provisioning retries, credential
rotation and revocation, interrupted writes, and restore of placement and
audit metadata. See [the prototype and cutover contract](file-storage-prototype.md).

### Workload Identity Federation TODO

Workspace Owners can manage service accounts, GitHub Actions trust
providers and exact impersonation bindings. The opt-in first exchange
targets one explicit project grant for app listing. Qualify assertion
delivery from an actual GitHub workflow in staging. Service account
grants for build or deployment, additional issuers and a wider credential
surface need their own acceptance. [IAM architecture](adr/0001-identity-and-cloud-authorization.md#workload-identity-federation)

### Application domains TODO

- [x] Reserve managed names and custom hostnames in Core. Verify custom
  DNS TXT ownership, expire unverified claims and release mappings on app
  deletion. Successful claims expose pending routing state.
- [x] Reconcile a verified mapping into an opt-in Kubernetes Ingress.
  Bind activation to recent edge observation and keep the hostname reserved
  until the previous route's withdrawal is confirmed.

- [ ] Default to `<app-slug>.spitzli.space` for Spitzli-managed app addresses.
  Offer `<app-slug>.spitzli.site` as an optional alternative. Confirm control
  of each zone and set up its wildcard DNS and TLS with the infrastructure
  team before making it available. Keep the platform issuer and Console on
  `spitzli.cloud`.
- [ ] Let customers map their own hostnames in the Console. Require DNS
  ownership verification before activating the route or issuing a
  certificate. Show the DNS records to configure, verification and TLS
  status, and removal. Bind each normalized hostname to one app and
  project, and clean up its route and certificate on removal. Test
  competing claims and reassignment with two projects.
  [ACME challenge types](https://letsencrypt.org/docs/challenge-types/)

## 10. Work packages, dependencies and acceptance

| Milestone | Build and hand off | Executable acceptance |
|---|---|---|
| **M0 · Empty foundation** | Create an empty workspace. Record the two continuity exceptions and decide the persistence approach using the transaction in section 2. Establish the independent build, minimal server and disposable PostgreSQL. Configure workspace lints, strict TypeScript and the quality checks in section 10 as each language enters the build. | Fresh checkout builds with a lockfile. Minimal binary starts without optional providers. Reviewers can trace implementation commits to the new tree and dependencies to their upstream packages. Baseline harness captures build size, idle resources and environment. |
| **M1 · Contract and generator spike** | Implement one resource kind, `CreateApp`, `GetApp`, `GetOperation` and operation events. Type configuration, receipt, errors, grants and provider invocation. Generate Rust/TS types, wire specs, reference preview and example fixtures. Test MCP version compatibility and HTTP/2/WS support through a local proxy. Exercise an SDK command using native gRPC and a real browser using WSS, then disconnect and resume a browser subscription. Run the Cedar proof of concept in section 8.1 and record the results in the architecture decision record. | SDK rejects a wrong resource ID type and missing required business input. Each adapter rejects invalid input at runtime. Fresh generation is deterministic. Test client compatibility against the first released greenfield contract once it exists. The web developer receives a versioned SDK and a handwritten example that imports its public entry point, creates an app and consumes the typed receipt. |
| **M2 · Durable headless Core** | Integrate the external Zitadel issuer with the Rust token verifier and implement scoped system roles in the mandatory `iam` crate. Deliver resource/operation tables, queue, outbox, quotas and native reference provider with persistent independent fixture state. Expose authorized e2e create/get/update/delete. | Two tenants pass positive/negative access tests with real issuer-issued access tokens. Wrong-audience tokens, missing grants and policy evaluation errors deny access before side effects. Concurrent creates, changed-key intent, lease loss after external effect, provider outage/drain and worker restart preserve state. Native conformance suite green, local demo takes one command. |
| **M3 · Four public protocols and remote gRPC** | Finish typed public commands/queries, watches/history and native MCP, WS, REST and gRPC registration. Implement private transport via gRPC. Run the same provider suite on native and separate gRPC provider processes. Produce install-aware catalogs, golden samples, offline bundle and SDK sandbox. | Real clients make independent calls on each surface including mutations. Run the published-style SDK example against the sandbox and verify terminal success, failure and wait cancellation. A remote MCP client completes the documented Zitadel flow and can invoke only actions within its delegation and the principal’s current grants. The cross-protocol scenario below passes for native and remote execution. Negative tenant, compatibility, error mapping, backpressure and docs-drift tests pass. Attach evidence. No screen is required. |
| **M4 · Real infrastructure and identity portability** | Implement one real non-Kubernetes provider for the first chosen product. An isolated Docker daemon is a small candidate. A VM offering may instead use a disposable hypervisor environment. Demonstrate create, update, observe and delete, plus login through a second compatible external OIDC issuer. Optional CLI wraps the SDK. | The selected provider contains exactly one identifiable resource for the repeated request. No dashboard or Kubernetes dependency. An explicit, audited mapping binds the new issuer and subject to the existing principal, preserving resource ownership, access decisions and audit identity. A matching email alone never links principals. Produce a tagged API/SDK handoff candidate. |
| **M5 · Independently shipped product extension** | Install a namespaced contract unknown when the Core was compiled. Bring its generated extension bindings, shared SDK runtime integration and gRPC implementation. Materialize docs, executable gRPC route, REST routes, WS messages and MCP catalog atomically. Exercise drain and upgrade. | Prebuilt server digest remains identical. A separately compiled client calls the new method on every public transport. A client without access cannot discover or execute it. Add/remove a second provider instance and verify ownership, route collisions, negotiation and existing-resource behavior. |
| **M6 · Hosted products** | Select individual product slices from section 9 by operator demand. Proxmox, VMware, deployment, builds, managed databases, billing and managed Kubernetes each get an independent release decision. | Each product has real provider end-to-end tests, typed contract, four public projections, reference docs, recovery evidence and an explicit support matrix. Self-hosted minimal profile stays green. |

M0–M3 are the initial coding assignment. A public cloud launch requires real provider, tenant isolation and recovery evidence beyond M3. The UI can move independently once the M1 bundle is available. Optionally, if operators must attach private REST-only, WS-only or MCP-only provider implementations, deliver the generated private bindings from section 6 as **M5b**. Test M5b by running the same provider conformance lifecycle against each advertised binding while public clients remain unchanged. A distribution can claim public four-protocol support with M3. It can claim unknown product extensions with M5, and private four-protocol driver support only after M5b. Keep this distinction in the public support matrix.

### Production backend release gates

These gates track the backend separately from Console readiness. Qualify
each advertised hosted capability before enabling it for customers.

#### Personal staging acceptance

- [ ] **Owner walkthrough on 9 December 2026.** Start with two test accounts
  and complete the configured Zitadel sign-up and verification email.
  Ensure the first account gets one personal workspace. Invite the second
  account, redeem the token and check the assigned role. Deploy an approved
  immutable image, follow the operation, and verify workload readiness on
  RKE2. Revoke the second account's access and check an open watch across
  two API replicas. Verify the app and operation receipt after a restore to
  disposable PostgreSQL. Record the deployment revision and request IDs.

If staging is still on the GitHub smoke profile, run `just demo-ui`, open the
printed loopback URL and switch between Lea and Tim. Use the actual Core
response panel to follow an app operation and check workspace isolation.

Preflight on 8 December 2026 against `6079434e`: local `just test-zitadel`,
`just test-api`, `just test-rollout` (schema 23 to 35 with rollback restore),
`just test-domain-routing` and `just test-demo-ui` passed. The existing RKE2
GitHub smoke deployment at generation 2 had the expected running image
digest and returned HTTP 200 on `/ready` through a temporary port-forward.
The dedicated routing namespaces were absent from RKE2. Hosted sign-up,
verification email delivery and the end-to-end run across two staging API
replicas remain open.

**Workspace and IAM API**

- [x] Support multiple Owners for account-managed workspaces. Guard the
  last Owner during concurrent changes. Projects remain assigned to the
  workspace when an Owner changes or leaves.
- [x] Add predefined Reader, Writer and Admin roles and
  owner-managed custom roles per workspace. Version role edits and pin
  custom-role invitations to their reviewed revision. Validate permissions
  against the Core catalog and audit role changes and assignments.
- [x] Core creates one personal workspace and a default project after a
  verified login. It lists workspaces and projects from live Cloud grants.
  Concurrent first calls and tenant isolation are covered by local tests.
- [x] Store project display names and icons and use them in the MCP
  consent picker. Core continues to bind authorization to project IDs.
  Desktop and mobile browser tests cover the picker.
- [x] Core lists non-deleted apps with a cursor within an authorized
  project. Local tests verify cross-project denial, access removal
  between pages and the SDK response over native gRPC and WebSocket.
- [x] Implement owner-managed expiring single-use invitations, verified
  redemption and membership listing and removal for personal workspaces.
  The browser Console can consume these endpoints when its account flow
  is ready.
- [x] Verify removal on the next protected request and on an open gRPC
  watch across two local API replicas. Exercise a buffered workload log
  in a PostgreSQL-backed test, and verify that another workspace remains
  available after removal.
- [ ] Connect the Console to the membership APIs and qualify managed
  identity organization policies. Track [account onboarding](#82-todo--hosted-identity-provisioning-and-account-management)
  and [workload federation](#workload-identity-federation-todo) alongside
  this work.

**MCP pilot**

- [x] The branded Login V2 dialog delegates `apps.read` on selected
  projects. Core binds each token to its own expiring, revocable grant and
  checks current IAM on protected calls. Local Zitadel tests cover consent,
  concurrent decisions across two login replicas, reversed code exchange,
  direct-issuer denial and independent revocation.
- [ ] Configure the registered pilot client, Core profile and two bridge
  credentials. Route the existing public issuer token endpoint through
  the bridge and verify the flow with the intended MCP client in staging.
  The Console can ship independently of this pilot.
- [x] Model Git build deployment as a distinct `apps.deploy` action. Migrate
  existing role permissions and recheck the grant at the build handoff.
- [ ] Qualify app-level deployment scopes and separate log permissions
  before offering them in MCP consent.
  See [scoped MCP delegation](adr/0001-identity-and-cloud-authorization.md#scoped-mcp-delegation).

**Safe upgrades and recovery**

- [x] The separate provisioning worker drains on SIGTERM and recovers
  durable work after a forced restart. Its independent restart was tested
  locally with the Kubernetes provider.
- [x] Drain the API, build worker and GitHub reporter with deadlines. Local
  evidence covers an in-flight API write, gRPC and WebSocket watches,
  active and queued builds, and checkpointing a report during shutdown.
- [x] Test schema 23 to 25 with the previous binary and restore the
  pre-upgrade backup. This schema change requires downtime.
- [x] Provide an audited operator command for an uncertain provisioning
  operation. Check the lease and generation before advancing the next
  observation by the pinned provider.

**Multiple API replicas**

- [x] Redeem each WebSocket ticket once across replicas. Test ticket
  issuance on one replica, redemption on another and simultaneous
  redemption attempts.
- [x] Enforce shared WebSocket ticket and connection limits per principal
  and concurrent watch and log follow limits per project. Test that a full
  project leaves capacity for another project.
- [x] Export queue age, retained failures and retries through a restricted
  operator snapshot without tenant or resource IDs.
- [ ] Qualify the limits under production-like mixed load and connect the
  queue exporter to staging monitoring and alerts.

**Public hosting**

- [ ] Qualify isolated execution of untrusted Git builds, including
  credentials, network access, resource limits and cleanup at the build
  boundary.
- [ ] Ship managed app routes under `.spitzli.space`, with `.spitzli.site`
  as an optional second suffix. Add custom hostname ownership verification,
  routing and TLS activation and removal. Test conflicting claims and
  reassignment between projects. See [application domains](#application-domains-todo).

### Cross-protocol acceptance scenario

1. Create two synthetic tenants and scoped actors. Actor A submits a valid create via REST using `Idempotency-Key: demo-job-001`. The provider commits the external effect. The harness deliberately drops the client response.
2. Actor A uses a real generated gRPC client with the same key and normalized input. It receives the original IDs. One row for the accepted operation, one quota reservation according to its lifecycle, one external allocation. Multiple attempt or request audit rows may legitimately exist.
3. Actor A subscribes via a WebSocket, records the cursor, disconnects, and resumes after an event or worker restart. Verify order in the declared stream and include the terminal state. A stale cursor returns the documented recovery response.
4. Actor A obtains the same result through MCP using `tools/list`, `tools/call` and its generated result schema. Actor B cannot read, mutate or subscribe to A's resource, replay its history, use A's receipt or learn a private plugin by guessing names on any interface.
5. Repeat the initial mutation independently using **each** transport as the origin. Test changed intent with the same key, invalid quantities, revoked grants, expired credentials, scope mismatch and provider timeouts. Verify no additional side effects. Using one protocol only for readback would leave the write path untested.

### Build and release checks

The agent should implement one documented local task and CI equivalent for each row. Example task names are proposed and do not exist yet.

| Task | What it must prove |
|---|---|
| `contracts:generate` / `contracts:check` | Clean generation, type and reference resolution, Buf lint/breaking against the released baseline (including JSON/source compatibility), projections, schema/semantic diffs, route collisions and documented versioning. |
| `test:api-parity` / `test:plugins` | Independent protocol clients, provider conformance, cross-transport idempotency and authorization, documented transport-only differences, mixed provider instances, runtime extension registration where supported. |
| `test:sdk` | Regenerate bindings twice from clean inputs and verify that the maintained SDK source is untouched. Compile downstream consumers using the documented imports. Run the public create/get/wait workflow over native gRPC and browser WSS with the REST product routes disabled. Keep the HTTPS identity and socket-ticket endpoints available as required. Exercise REST separately with an HTTP client. Check the exported API against its released baseline. Include an extension consumer when M5 ships. |
| `test:recovery` | Real PostgreSQL, transactional reservations/outbox, contention, lease fencing, external success before crash, retries, restore to an empty DB, old/new schema upgrade fixtures as releases accumulate. |
| `docs:check` | reference build and link check, registered-vs-documented contract diff, OpenAPI/AsyncAPI validation, live MCP schemas, gRPC descriptor/handler parity, compiling/running public examples and private metadata redaction. |
| `bench:baseline` | Controlled environment. Native vs remote, idle vs load, same-node vs cross-node when available. Capture RPC/queue/DB time separately, throughput, retries/errors, RSS and latency percentiles. Store signed-off thresholds only after repeated baseline runs. |
| Rust quality | Check `cargo fmt --all -- --check`, a locked workspace build, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace` and doctests. Exercise minimal, standard and other supported feature profiles. Verify workspace lint inheritance, dependency boundaries and the `iam` package name and manifest path with Cargo metadata once the crate exists. |
| TypeScript quality | Run `tsc --noEmit` with `strict: true`, plus type-aware linting that rejects explicit `any` and unsafe assignments, arguments, member access, calls and returns. Include tests, maintained SDK code, generated bindings and a compiling downstream consumer. Run the Bun test suite and malformed-input cases for runtime validators. |
| Behavioral coverage and release | Tie each acceptance criterion to named automated tests and their results. Run the SDK integration matrix and a clean-host smoke test. For IAM, cover allow, default deny, policy evaluation errors, wrong tenant, revoked grants and list filtering. Assert that a denied mutation creates no operation and makes no provider call. Review uncovered behavior before merging. |

**Compatibility and retirement.** Publish independent platform API, capability, plugin artifact, SDK and MCP protocol versions. Test the last supported client against the new server and the new client against an older provider for the common capability subset. Expose versioned replacements side by side, mark deprecated surfaces in every generated reference, give operators a drain/migration path and retire a version only after live references clear. A removed JSON enum label or a changed MCP scope can be a breaking change even when protobuf bytes still decode.

**Operational deliverables.** Provide error, metric and event dictionaries. Backlog/lease/degraded provider dashboards or queries. Tested DB and key recovery steps. Upgrade and rollback semantics. Runtime capability inspection. Redaction for every transport. And a compact release matrix (contract version, provider version, runtime, transports, tests actually run). Use bounded metric labels and avoid recording credentials, tenant payloads or high-cardinality resource IDs in metrics. A clean process restart must recover in-flight operations without a human-only workaround. If a downstream service cannot resolve its last external action, the platform must show exactly what an operator needs to reconcile it.

## 11. Owner decisions and boundaries of this revision

- Only the Console technology family is carried over as a stack requirement. Choose backend libraries, service boundaries, build tooling and documentation rendering for the new design. Confirm protocol compatibility using actual clients.
- Zitadel runs as infrastructure. Spitzli IAM belongs to the Rust Core and is mandatory for every deployment. Cedar is the intended embedded Rust evaluator. Section 8.1 defines the outstanding validation before production adoption. Warpgate handles privileged access to the hosted infrastructure.
- The design proposes contract-first Protobuf plus typed binding metadata. Annotations, URL spellings, the example app service and remaining workspace paths are proposed implementation decisions. The internal crate name `iam` and its path `crates/iam` are fixed. The repository snapshot does not prescribe those identifiers.
- First-party SDKs pair generated protocol bindings with a hand-maintained public API. Section 7.1 assigns ownership so contract changes propagate once and each language keeps a reviewed developer experience.
- Four **public** native surfaces, including plugin-defined public commands, are a release requirement. Private provider transport can be selected independently. New extension SDKs have compile-time types for clients using that contract. Runtime discovery remains available for generic hosts.
- The greenfield project starts a new internal schema and API. If users still depend on old endpoints, stored resources, OAuth clients or identity bindings, inventory those consumers separately and provide an explicit transition before changing their endpoints. No adoption of old application structure or silent cutover follows from this review.
- Initial deployment scope, hardware availability, provider capabilities, exact commercial plans, latency targets, physical failure domains and RPO/RTO have not been measured here. Record evidence before promising them. UI design remains with the web developer.

## 12. Primary technical references

The GitHub links in sections 2 and 3 establish the Console context and contributor attribution. Pin standards and tool versions in the implementation repository. Validate behavior with an independent client. These specifications inform the new design.

- gRPC core concepts, deadlines and reflection. [RPC lifecycle](https://grpc.io/docs/what-is-grpc/core-concepts/) · [Deadlines](https://grpc.io/docs/guides/deadlines/) · [Reflection](https://grpc.io/docs/guides/reflection/)
- Protobuf fields, JSON and compatibility rules. [Language guide](https://protobuf.dev/programming-guides/proto3/) · [ProtoJSON](https://protobuf.dev/programming-guides/json/) · [Buf breaking rules](https://buf.build/docs/breaking/rules/)
- REST and event documentation. [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.1.html) · [HTTP Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html) · [WebSocket](https://www.rfc-editor.org/rfc/rfc6455.html) · [AsyncAPI 3](https://www.asyncapi.com/docs/reference/specification/v3.0.0)
- MCP. [Protocol revisions](https://modelcontextprotocol.io/specification/versioning) · [Versioning and discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [Transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports) · [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- Browser transports. [Official gRPC-Web client and supported streaming modes](https://github.com/grpc/grpc-web#streaming-support) · [Browser WebSocket API and buffering](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket)
- Deployment and identity. [Kubernetes multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/) · [RKE2 HA](https://docs.rke2.io/install/ha) · [CloudNativePG storage](https://cloudnative-pg.io/docs/devel/storage/) · [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html)
- Identity and authorization. [Zitadel access token validation](https://zitadel.com/docs/guides/integrate/token-introspection) · [Cedar authorization and evaluation errors](https://docs.cedarpolicy.com/auth/authorization.html) · [OAuth protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728.html)

## Agent kickoff

Read sections 1 and 2 before writing code. Apply the naming, typing, control-flow and test standards in section 1.1 to every implementation slice. Start in an empty implementation tree. Use the two approved continuity items only, and implement everything from fresh sources. Begin with one business operation and justify the smallest dependencies it needs. Implement M0–M3 in order. Start with a short architecture record defining the typed public operation, private provider boundary, external OIDC trust, Core IAM enforcement and generation pipeline. Demonstrate the first operation through four real clients, a durable database and a separate provider process. Produce working tests and the SDK/docs bundle for the web developer. Record the performance ideas you tested, their contributor attribution, their measured outcomes and the experiments deferred. Report actual commands, evidence and remaining gaps at each gate.
