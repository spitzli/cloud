# Provision an organization from an approved bundle

One Core installation selects a plan for new organizations admitted by its
private portal. Configure organization-only onboarding, apply migrations through 61,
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
digest and exact manifest digests. Keep the runner bindings and approvals available until all jobs for the
old pin finish. API-managed plans include the bundle in PostgreSQL.

## Manage plans from an operator UI

Start the private `config-serve` listener with operator authentication.
Grant its dedicated database login the two additional functions below,
substituting the actual configuration role. The API and worker keep their
own roles.

```sql
GRANT EXECUTE ON FUNCTION read_saas_control(),
  change_saas_control(bigint,text,text,jsonb,bytea,text)
  TO installation_operator;
```

For API-only setup configure `saas_runners` and optional `saas_plugins` as in
[cloud.example.yml](../../cloud.example.yml) alongside the private portal.
Use consistent bindings across operator and worker processes. A named runner
maps to a fixed loopback origin and private credential. The host controls
those bindings. Restart the affected processes after changing host bindings.
The file-seeded block `saas` also registers a runner named `default`.
`config-import` and the configuration watcher import its plan with the other
settings in a single transaction. A repeated seed preserves API edits.
Conflicting file edits are rejected. Use the disable action to turn off
provisioning explicitly.

Fetch `GET /v1/operator/saas` with the operator bearer credential. The
response contains the current revision, active pin or null, stored plans by
pin, available engines, and a catalog of runner aliases and required and
optional plugins. Required plugins are included automatically. Send the
quoted ETag in `If-Match` on each `PUT /v1/operator/saas`. Use the latest
response ETag for the next operation. A missing precondition returns 428,
a concurrent edit returns 412. Reload the document on conflict.

Stage an immutable plan with this JSON shape. The API verifies the digest,
runner and plugin selection. The engine validates the deployment syntax at
execution time. Upload only reviewed templates with secret references.
The plan table and its backups contain the exact artifact bytes.

```json
{
  "action": "stage",
  "engine": "helm",
  "runner": "eu",
  "plugins": ["hosting"],
  "sha256": "<64 lowercase hexadecimal characters>",
  "artifact": "<base64 of the packaged chart>"
}
```

Omit `artifact` to reuse a stored digest while changing engine, runner or
plugin selection. The response includes the resulting `pin`. Use
`{"action":"activate","pin":"<pin>"}` to switch new orders or roll back to an
earlier plan. Use `{"action":"disable"}` to stop creating provisioning jobs.
Organization creation stays enabled. Accepted jobs retain their pin and
continue after a switch or disable. Each write returns `x-request-id` and
records the revision and actor in `saas_plan_audit`.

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

For UI-managed plans you can replace the approval filename with
`--managed`. This explicitly delegates deployment authority to the worker
and to operators allowed to activate plans. Use an isolated runner, a
dedicated token for each installation and only trusted operators. A fixed
approval file limits execution to a single reviewed pin.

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

## Instance runner protocol v2

Dedicated instances (ADR 0009) use the same `saas_runners` bindings. The
offering revision field `target.runner` selects the runner alias. Run the
worker with `instance_secrets` configured and the restricted
`CLOUD_WORKER_DSN`, after applying migrations through 64:

```sh
server --config cloud.yml instances-worker   # or --once for a single job
```

For an apply job the worker sends `PUT /v2/instances/<instance>`. A delete
job uses `DELETE` with the same descriptor. Requests carry the bearer runner
token, `x-request-id` and `idempotency-key: <instance>-<generation>`. The JSON
contains decimal string IDs for `instance`, `organization` and `job`, plus
`offering`, `revision`, `generation`, `slug`, `host`, `deploy` (`engine`,
plan `pin` and artifact `sha256`), `target` (`vm_profile`, `address_domain`)
`tools` and `viewer` (true only for an offering without SaaS mode whose
revision includes the `database-viewer` tool; runners open database-viewer
tunnels only for such instances, ADR 0010). Apply requests add `values_url`
and a one-time `values_token`.
The body never contains configuration values.

Fetch values during the PUT with
`GET <values_url>` and `authorization: Bearer <values_token>`. The response
is `{"values": {"ENV_NAME": "..."}}` with `cache-control: no-store`. The
worker serves this endpoint on a loopback listener, by default on an
ephemeral port; set `CLOUD_INSTANCE_VALUES_LISTEN` to choose another
loopback address. The worker resolves values for each attempt. It decrypts
secrets, generates missing generated values and applies derivations and
templates. Resolved values exist only in worker memory while that runner
request is open. PostgreSQL stores only the token's SHA-256, bound to the
job and claim attempt and valid for 5 minutes. A token works once. A
repeated fetch returns 410. An expired, unknown or other-job token returns
404. A later attempt sends a new token. Never persist or log the values.

Fetch the approved plan artifact from the same origin with
`GET /v2/jobs/<job>/artifact` and the same `values_token`. The worker
returns the exact artifact bytes as `application/octet-stream` with
`cache-control: no-store`. The token is not consumed: it works before or
after the values fetch, as long as the PUT is open and the claim is held.
Afterwards the endpoint returns 404, and 410 when the claim is lost. Verify
the bytes against `deploy.sha256` before using them.

| Answer | Effect |
| --- | --- |
| `202` with `{"progress":"<code>"}` | Records the progress and asks again after 3 seconds. Codes: `accepted`, `server`, `network`, `dns`, `storage`, `deploy`, `health`, `dns_removal`, `server_removal`, `storage_removal` |
| `200` and `x-spitzli-generation: <generation>` | Apply succeeded; the instance becomes `ready` with this observed generation |
| `204`, `x-spitzli-generation` and `x-spitzli-report: {"dns":"absent","server":"absent","storage":"absent"}` | Deletion confirmed; the instance becomes `deleted` and its organization can be archived |
| Other 4xx except 408, 409, 425 and 429 | Refusal: a provisioning instance pauses at once |
| Anything else, a wrong generation or an incomplete report | Retry with backoff; after 8 failures the job stops |

A failed reconcile leaves a previously ready instance `ready` with progress
`reconcile_failed`. Applies older than the desired generation are
superseded and never delivered. Delete jobs never close on an error. After a
refusal or eight failures they retry hourly with progress `paused`. Each
attempt holds a 90-second lease and a 30-second request deadline. Each
instance has at most one leased job. Logs carry `request_id`, `instance`,
`job`, `generation` and `attempt`. Run `just test-instance-worker` for the
fake-runner evidence.

The attempt number is the job's fencing token: `finish_instance_job` only
records a result for the current attempt while its lease is live and the
instance is still bound to its organization. Value reads, generated-value
storage, token minting, token use and the artifact also need the job's
generation to still be the instance's desired generation: a values change or
deletion during an apply fences the running attempt out, and the newer
generation is delivered instead. The worker reads public values and
ciphertext in one snapshot. Runner answers are read with a hard 4 KiB cap
while streaming.

A delete job becomes claimable at `delete_after` (request time plus
the instance revision's `lifecycle.delete_grace` in seconds, falling back to
`instance_delete_grace_seconds`, default 24 hours), never while another job
of the instance holds a lease, and not while an apply may still run at the
runner: an apply that ended without a final answer (`202` progress,
superseded meanwhile or a lapsed lease) keeps its lease time, and the delete
waits until that time is more than 10 minutes past. An apply that ended with
`200`, a refusal or a failure does not hold the delete back.

**Runner rule (protocol v2):** a `DELETE`, or a `PUT` for a newer generation,
must cancel any in-flight apply of the instance and wait until it has
stopped (including remote processes such as SSH sessions) before it answers
`202`, `200` or `204` or starts its own work. Core's 10-minute window only
covers runners that break this rule. Until then the customer can cancel the
deletion. Reveals are refused while an instance is deleting. When the runner
confirms the deletion, Core removes the instance's values and ciphertext and
keeps its secret event trail.

With an active SaaS-mode offering, an accepted onboarding creates only the
provisioning instance. The legacy `saas_installations` job is not queued. The
worker generates the instance's missing generated values on its first apply.
One trigger function decides between the two owners once per onboarding. The
instance takes the organization slug; when that is taken or reserved it gets
`i<instance ID>`, a form customers cannot choose.

bcrypt never truncates: a `bcrypt(n)` delivery needs `password(12..71)`, and
derived templates cannot use bcrypt (use `sha256`).

### Database grants

| Role | Functions |
| --- | --- |
| `spitzli_api` | `instance_offering`, `instance_projects`, `instance_project`, `list_instances`, `read_instance`, `lock_instance`, `create_instance`, `change_instance`, `delete_instance`, `cancel_instance_delete`, `list_instance_secret_events`, `list_catalog_offerings` |
| `spitzli_reveal` | `reveal_instance_secret` (login set as `CLOUD_REVEAL_DSN` for `api`) |
| `spitzli_operator_reveal` | `operator_reveal_instance_secret` (login set as `CLOUD_OPERATOR_REVEAL_DSN` for `config-serve`) |
| `spitzli_worker` | `claim_instance_job`, `finish_instance_job`, `instance_job_entries`, `instance_job_secrets`, `instance_job_artifact`, `store_instance_generated`, `mint_instance_job_token`, `consume_instance_job_token` |
| config role | the operator functions listed in [apps/operator/README.md](../../apps/operator/README.md) |

Migrations grant the first four. The config role is granted at
provisioning. No runtime role holds table privileges on these tables.
