# ADR 0004 · Installation configuration and extension UI

## Database authority

PostgreSQL owns managed configuration after the first import or operator API
write. The first managed sections are `file_storage` and
`worker_concurrency`. With an empty installation configuration, existing
deployment YAML remains usable for these sections. Storage placement reads
the current database revision when registering a new area. Provisioning
workers read their lane count at startup.

The operator can import a YAML file explicitly or start the private operator
service with that file as its seed. A watcher then processes edits to the
seed. It compares values with the last accepted import. Unchanged YAML
preserves API changes. Disjoint edits merge. If the file and API change the
same setting to different values, the revision stays in effect and the
conflict is reported. Omission preserves a value. An explicit `null` can
remove a value previously imported from that file, subject to validation.
API edits use a revision check. The new settings revision and audit entry
commit together. The audit records the database operator identity, source,
request ID and changed sections, without configuration payloads.

The operator API is a separate loopback listener with a named database
login. It accepts a dedicated staff OIDC profile or a private machine bearer
credential file. The [operator panel](../../apps/operator/README.md) calls the
API server-side with the staff credential. Host-local trust
roots, executable paths and secret resolution stay with deployment
configuration. Ordinary product APIs cannot change the installation settings.

## Storage by purpose

An operator defines a named purpose, its default backend instance, and
optional workspace overrides. The workspace override wins. A purpose
without a matching destination fails. Registration resolves the policy and
pins the backend, root and credential reference in the same database
transaction. Replays return the original placement. New policies apply to
future areas. An in-use instance or credential cannot be removed or
retargeted by editing settings. Use a new instance and migrate the area.

Managed storage accepts approved hosts from the bootstrap allowlist and
opaque credential references. Key material remains in a secret store.
The first import that adopts existing areas must include their registered
destinations. It cannot infer endpoint identity from the legacy instance
names alone. Production transfer activation still needs durable file state,
qualified providers and a bounded resolver for runtime credentials.

## Configuration inventory

| Surface | Current source and direction |
|---|---|
| Core storage registry and placement | Managed PostgreSQL settings with YAML import and operator API. Existing per-area placement remains durable and scoped. |
| Provisioning worker concurrency | Managed setting, read when the worker starts. |
| Core cache, account profile, MCP bridge, app-domain resolver, GitHub Console and builds | Deployment YAML today. Move safe policy settings through typed configuration profiles. Resolve identity trust, DNS and egress, bridge credentials and executable allowlists on the deployment side. |
| Core workload exchange and product/API switches | YAML or process environment today. Treat issuer trust and route exposure separately from safe product toggles before making enablement an operator API operation. |
| API, worker, builder, reporter, metrics and admin database connections | Bootstrap DSNs, database roles, listeners, public origin and the operator authentication root. The database cannot provide the credentials needed to reach it. |
| Docker, Kubernetes and external build processes | Provider-local configuration, credentials, network and cluster access, allowed images and executable paths. Add versioned provider schemas for settings that can be changed through approved operator profiles. Keep cluster credentials and process identity host-local. |
| Extension install and provider lifecycle | Approved manifest and provider lifecycle already tracked in PostgreSQL. Deployment supplies the artifact, descriptor and provider credential. Typed settings can now be edited per approved revision and provider instance. |
| Console and Login V2 | Service bootstrap origins, OIDC trust and session keys remain local. The Console can consume managed policy and plugin slots through its server-side session path. |

Audited secrets rotation, endpoint registration, managed database and backup
policies, build artifacts and the full onboarding wizard have separate
contracts. A file-area purpose assigns storage for new file areas.
It does not reroute the builders or backup workers on its own.

## Extension settings and UI

An extension can declare a configuration message in its pinned Protobuf
descriptor and UI contributions for the installation settings or a project
tools slot. Core validates configuration, exposes a derived form schema,
and stores values under the approved manifest digest and provider instance.
An authorized invocation supplies only that instance's typed configuration
to the provider using binary gRPC metadata. Use configuration for
non-secret settings. Provider credentials and secret resolution remain in
deployment configuration. Compatibility checks pin configuration and UI to
the extension's contract. Changes that need a schema migration go through
an explicit upgrade path.

The first UI contract is declarative. The operator panel renders the
`installation_settings` form at `/plugins/{instance}` from the derived
schema of the approved revision. It edits scalar fields and keeps nested
messages, lists and maps unchanged. It uses the Staff session, CSRF proof
and `If-Match` revision. Core records the staff identity in the audit
entry. The customer Console lists `project_tools` at
`/projects/{project}/tools` through `GET /v1/projects/{project_id}/extensions`.
Core lists a tool only when the checks for an invocation pass for that
caller and project: identity, workspace membership, project grant,
approved revision, active provider and stored configuration. The route
exists without an installed extension and answers an empty list otherwise,
so private extensions stay concealed. Every page view, listing and
invocation repeats these checks in Core. Neither surface runs plugin code.
[spitzli/cloud-plugin-template](https://github.com/spitzli/cloud-plugin-template)
is the public starting point for authors. `just test-plugin DIR PROVIDER`
validates, installs, configures and calls a plugin from a separate checkout.

Independently deployed plugin pages can later use microfrontends with an
approved, digest-pinned bundle on a distinct origin. Embed a sandboxed
frame with a restricted host bridge. Bind messages to the expected source
window and exact origin under the selected frame policy, use a versioned
message schema, enforce current tenant and extension permissions in Core,
and keep Console credentials inside the host. A frame with an opaque origin
needs a dedicated channel handshake to authenticate messages. Module
Federation loads plugin code into the host JavaScript environment. That
belongs only to components that share the host's trust boundary.
[Microfrontend overview](https://single-spa.js.org/docs/microfrontends-concept/) ·
[Iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox) ·
[postMessage origin and source](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)

## Onboarding sequence

The wizard can read the current revision, collect backend destinations and
purpose policies, validate the managed settings, submit the expected
revision and display the audited result. It needs a staff session first.
Secret material goes through the deployment secret path. For a plugin,
validate its manifest and descriptor, approve the revision, select its
provider instance and render the typed settings contributed by that
revision. Keep permission checks on writes and invocation in Core.
