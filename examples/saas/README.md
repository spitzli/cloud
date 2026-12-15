# Provision an organization from an approved bundle

One Core installation selects a plan for new organizations admitted by its
private portal. Configure organization-only onboarding, apply migration 60,
then enable the `saas` block in [cloud.example.yml](../../cloud.example.yml).
The portal supplies its usual organization, workspace, project and operation
key. Core adds a durable job in the same transaction. Repeating the request
returns the original IDs and current `provisioning` state. An existing receipt
without a job stays unchanged. Stop any previous portal-side provisioning
for new orders before switching to this worker.

Choose a trusted artifact up to 16 MiB. Calculate its SHA-256 with
`sha256sum`. Explicitly list deployment-specific provider manifests in
`saas.plugins` by installation ID. Core also includes configured identity
plugins and read extensions. Each of these manifests must declare
`saas: true`. Opt-in describes compatibility. Core IAM, provider bindings and
release approval still apply. The plan pin covers the engine, artifact
digest and exact manifest digests. Keep the original artifacts, configuration
and matching worker available until its queue drains. A different pin only
claims jobs for that pin.

## Run the reference adapter

Create an independent random transport secret in a private file owned by
the service user. The example uses a 64-character hexadecimal string.
Run these commands from the Core checkout, substituting your deployment
paths. The approval JSON contains digests only. Review it before starting
the adapter. Run the worker separately with its restricted
`CLOUD_WORKER_DSN`. Only the worker and adapter need the transport secret.

```sh
server --config cloud.yml saas-plan > approved.json
bun examples/saas/reconciler.ts approved.json saas-runner.secret /var/lib/spitzli/saas 8181
```

```sh
server --config cloud.yml saas-worker
```

The distribution launcher exposes the optional role as `./start saas`.
Use `saas-worker --once` to process at most one due job. The single-process
example runs trusted operator code with the deployment tools and credentials
of its host. Give it a dedicated environment, an exclusive state directory
and a reserved resource prefix. These templates can create privileged
resources. Isolate the executor and review all referenced images, providers,
modules and external state backends before running them.

| Engine | Input | Tenant binding |
| --- | --- | --- |
| `helm` | Packaged Helm chart | Release and namespace `spitzli-<organization>`, string value `spitzli.organization` |
| `compose` | Self-contained Compose YAML | Project `spitzli-<organization>` and environment variable `SPITZLI_ORGANIZATION` |
| `iac` | Single OpenTofu HCL file | Private working directory per organization and string variable `organization` |

Keep IaC state encrypted and backed up. Remote state and shared services
must be scoped by tenant. Use workload health checks so the tool's success
reflects readiness. The adapter records completed pins on disk so an acknowledgement lost
after completion can be replayed. A crash before this write can retry an
apply. Use idempotent hooks and persistent, tenant-scoped state. The
reference adapter covers initial creation and retry.
A separate operator workflow owns migrations, upgrades and decommissioning.

## Implement a reconciler

The worker sends an authenticated loopback HTTP PUT to
`/v1/installations/<organization>` with `x-request-id`, a bearer token and
`idempotency-key` equal to `<organization>-<pin>`. The JSON contains
`tenant` (decimal string IDs for organization, workspace and project, plus
`request_id` and `attempt`), `plan`, `pin` and base64 `artifact`.
Verify the approved pin and digest before applying. Reconcile repeated
requests to the same installation, including after a lost response.

HTTP 200 and `x-spitzli-ready` matching the idempotency key certify readiness.
Return 202 for work in progress. Transport failures and missing confirmation
retry with backoff. Permanent 4xx responses pause the job except 408 and 429.
The worker uses a 90-second lease and a 30-second request deadline.
PostgreSQL records attempt and outcome in `saas_audit`. Stale attempts and
changed ownership cannot confirm readiness. An external action already
started may still finish after a transfer or archive.

Run `just test-organization-onboarding` for the PostgreSQL and worker tests.
Run `bash examples/saas/smoke.sh` with Docker Compose and a debug server build
for a local deployment and replay using a disposable Alpine container.
