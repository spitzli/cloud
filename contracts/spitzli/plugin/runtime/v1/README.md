# Private plugin runtime v1

The host binds a single approved project to one provisioned plugin installation.
Operators provision the [private plugin database](../../../../../providers/postgres/README.md)
with `jobs: true`, then run `server --config cloud.yml plugin-database sync`.
Re-run sync for an existing installation when upgrading. Schema migration
and checksum verification happen inside the same bootstrap transaction. Core
migrations never run in the plugin database.

Mount only that installation's private runtime DSN file in the gateway.
The namespace matches the name passed to the provisioner. Every namespace
must identify a single installation. The SQL runtime verifies the namespace
and runtime role against a read-only identity row before accepting calls.
The host supplies the project from the authorized scope on every dispatch.
Workers holding the raw database credential are trusted across their own
installation. Never issue that credential to a user or an untrusted plugin UI.

A minimal deployment approval can include the following runtime section.

```json
{
  "runtime": {
    "namespace": "example.alpha",
    "dsnFile": "/run/plugin/alpha/runtime.dsn",
    "actions": ["data.put", "data.get", "jobs.status", "jobs.tick", "runtime.diagnostics"],
    "secretDirectory": "/run/plugin/alpha/hooks",
    "webhooks": {"events": "events-key"}
  }
}
```

Only listed actions are available. Authorize the corresponding grants
`runtime.data.put`, `runtime.data.get`, `runtime.jobs.status`,
`runtime.jobs.tick`, `runtime.runtime.diagnostics` and `webhooks.events`
for this example. Removal of a grant prevents new host admission. A worker
must still check current grants before executing side effects.

## Action inputs

[actions.json](actions.json) describes the internal schemas. The private
operator gateway wraps these in an invoke request and takes operationId from
the envelope. Do not send operation_id in the nested input. An example write
using installation revision 1 follows.

```json
{
  "revision":1,
  "operationId":"3a3272a2a3cb4906a721d1cc09de036a",
  "action":"data.put",
  "input":{"key":"preferences","expected_revision":0,"value":{"format":"pdf"}}
}
```

The runtime serializes project writes. A successful write and its receipt
commit together. Retry the original operation with identical data and ID.
A changed request with the same ID conflicts. Runtime receipts retain only
the input digest, correlation and result metadata. Operators should include
the receipts and job history in their retention and recovery plan.

| Actions | Behavior |
| --- | --- |
| data.put, data.get, data.archive | Create at revision zero. Subsequent writes require the exact revision. Archiving clears content and retains a revision tombstone. |
| data.list, data.export | The list omits content. Export includes JSON values. Continue with the returned next key as after until next is null. Each page is a live read. |
| jobs.enqueue, jobs.status, jobs.list, jobs.cancel | Enqueue JSON with optional due_at. An unexpired lease prevents cancellation. List and status never return payloads. |
| jobs.schedule, jobs.schedules, jobs.unschedule | Revisioned one-shot, fixed-interval or UTC cron schedules. Set first_at in Unix seconds and interval_seconds to zero or 60–31536000. |
| jobs.tick | Emit at most 32 due jobs per tick and erase up to 32 expired failure payloads. Concurrent replicas use the same project fence and stable execution IDs. Downtime coalesces missed intervals into one pending job. |
| jobs.dead_letters, jobs.retry | Inspect failed jobs and requeue each failure once within seven days. The retry has a fresh lease identity. The previous row links to the replacement. |
| runtime.diagnostics | Project counts for records, active schedules, webhook deliveries, pending jobs, active leases, failures, completions and cancellations. |

For a UTC calendar schedule, set interval_seconds to zero and include a
five-field cron expression. For example, `"cron":"15 9 * * MON-FRI"` selects
09:15 UTC on weekdays. first_at bounds the first occurrence inclusively.
The runtime uses croner to compute the next occurrence. With zero interval
and no cron expression, the schedule fires once at first_at.

The operation input limit is 64 KiB. Per project there are at most 10,000
record keys including archived keys, 32 MiB of current JSON, 1,024 schedule
keys and 10,000 pending jobs with 64 MiB total pending payload. List pages
contain up to 32 items. The automatic scheduler requires jobs.tick on an
active installation. The plugin worker consumes jobs using the existing
`provider::jobs::claim` and `finish` API, which owns lease expiry, exponential
backoff and eight-attempt exhaustion. Claims are at least once. For an
external effect use the installation, project and original_id returned by
jobs.status as your stable key, including on an operator retry.
A terminal job's payload is removed from the queue. Failed jobs retain a
private recovery copy until retry or expiry cleanup by a tick. If ticks
are disabled, arrange cleanup before relying on physical retention limits.

## Files

References are data, never bearer credentials. Use the existing Workspace
File API for actual content. A host with an authorized AccountActor and
approved workspace and area can call `PluginFileRef::capture`, then persist
the resulting reference in a record. On reuse, call `PluginFileRef::resolve`
with fresh FileAccess. It checks actor expiry, workspace, area, current read
authorization and content checksum. Do not hand signed URLs or placement
credentials to the record store. Continue normal authorization checks
between streaming chunks.

## Webhook inbox

The gateway exposes an explicitly mapped private endpoint at
`POST /v1/operator/plugin-control/webhooks/{id}/{endpoint}`.
The sender supplies exactly one `spitzli-signature` header of the form
`t=<Unix seconds>,v1=<64 hexadecimal digits>`. Use a separate random
32–4096 byte secret per installation and endpoint. Mount the exact bytes
including any newline. Rotation takes effect on the next read.

Compute HMAC-SHA256 with the endpoint secret over the following sequence,
with four LF delimiters and no extra byte after the raw request body.

```text
timestamp
installation namespace
decimal project ID
endpoint
raw body
```

The body is an object containing id and payload. The host chooses the
webhook job kind. Sign the original UTF-8 bytes. A timestamp outside five
minutes is refused. Retrying with a fresh timestamp requires the exact same
body. Duplicate IDs with changed bodies conflict. The inbox and job commit
together before HTTP 204. No incoming signature, credential, or raw body is
placed in the status API or logs. Provider-native protocols such as Stripe
keep their own signature handlers.

## Verification

Run the following from the Core root, with the PostgreSQL 18 Alpine image
already available on a local Docker socket.

```sh
providers/postgres/test-plugin-runtime.sh
cargo run --locked --offline --quiet -p spitzli-postgres --example runtime_contract |
  diff -u contracts/spitzli/plugin/runtime/v1/actions.json -
```

The gateway tests use tests/plugin_runtime_fixture.py and
tests/plugin_runtime_gateway.py. The optional ignored Workspace file test
runs against a separate fresh Core sandbox with restricted database roles.
