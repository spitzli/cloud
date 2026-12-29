# PostgreSQL adapter

The adapter declares [database and queue capabilities](plugin.yml) in one
package. An installation selects the Core database and the event relay
independently. Keep PostgreSQL as the Core store and use
`event_queue.backend: database` for the PostgreSQL event queue, or choose
`event_queue.backend: rabbitmq` to relay events to RabbitMQ. Provisioning
and build jobs remain in the Core store in either setup.

The database, relay and consumer use separate database logins and grants.
The manifest describes what the adapter provides. Runtime configuration
and database permissions control which role can use each capability.

## PostgreSQL plugin event queue

The database queue stores plugin event envelopes in the Core PostgreSQL instance.
The relay confirms publication after the database commits. Republishing the
same ID, topic and payload succeeds. Reusing an ID with different content fails.

To enable the database queue, apply the Core schema migrations. Create two
database groups (skip any existing group), then apply grants as the table owner.

```sql
CREATE ROLE spitzli_event_relay NOLOGIN;
CREATE ROLE spitzli_queue_consumer NOLOGIN;
```

```sh
psql "$CLOUD_ADMIN_DSN" -v ON_ERROR_STOP=1 -f providers/postgres/plugin-queue-grants.sql
```

Give the relay login membership in `spitzli_event_relay` and set
`CLOUD_EVENT_RELAY_DSN` to its DSN. The trusted system consumer needs a
separate login with membership in `spitzli_queue_consumer`. This consumer
can read event payloads for all projects. Reserve its credential for service
code that is authorized to process installation-wide events.

Start `server plugin-event-relay` with the database backend and enable
the managed `plugin_events` setting. Consumer code opens
`spitzli_postgres::plugin_queue::PostgresQueueConsumer` with the consumer DSN.
`claim()` leases one message for 30 seconds. On success call `ack(&delivery)`
after committing the downstream effect. For a transient failure use
`retry(&delivery, delay)`. Both methods return false if the lease has expired
or been released. Consumers deduplicate downstream effects using the stable
message ID because a crash between processing and acknowledgement can redeliver.

Acknowledgement releases the payload and retains the ID, topic and SHA-256
digest to recognize late publisher retries. Storage grows by one such record
per distinct event. The current backend provides one competing-consumer queue
per installation.

### Deliver Core events to plugins

Apply schema 43 and enable `plugin_events` in the installation configuration.
PostgreSQL creates a delivery row for each matching live project grant in the
same transaction as the committed outbox event. This works independently of
whether the external event relay uses PostgreSQL, RabbitMQ or is stopped.
The only event currently emitted is `AppProvisioned`.

Create a `spitzli_event_dispatcher` NOLOGIN group, apply
`plugin-event-dispatcher-grants.sql` as schema owner and provision a dedicated
login in that group. Give only the dispatcher this login through
`CLOUD_EVENT_DISPATCHER_DSN`. Subscriber processes receive only their private
gRPC transport token, which is read from a file owned by the dispatcher user
with permissions 0600 or 0400.

```yaml
event_consumers:
  invoices:
    plugin_id: example.invoices
    version: 1.0.0
    manifest_sha256: "<64 hex characters from the approved release>"
    endpoint: https://invoices.internal.example
    token_file: /run/secrets/invoices-event-token
```

Start `server --config cloud.yml plugin-event-dispatcher`. As database owner,
grant a reviewed release explicitly for a project. The following example uses
psql variables. Set them to the approved values before executing it.

```sql
INSERT INTO plugin_event_subscriptions (project, installation, plugin_id, version, manifest_sha256)
SELECT id, :'installation', :'plugin_id', :'version', decode(:'digest', 'hex')
FROM projects WHERE id = :'project_id'::bigint
RETURNING id;

UPDATE plugin_event_subscriptions SET revoked_at=clock_timestamp()
WHERE id=:'subscription_id'::bigint AND revoked_at IS NULL;
```

Revocation cancels pending rows and fences late receipts. A call already
admitted may finish. Regranting creates a new subscription for future events.
On project transfer, explicitly review project-scoped grants. Existing
subscriptions attach to the project ID. The Core installation owner manages
these grants and reviews the destination and release together.

Each attempt uses private `EventConsumer.Deliver`. A timeout, transport failure
or retry receipt reschedules the same delivery ID with bounded backoff.
Consumers must deduplicate effects durably using that ID. A rejection or eight
failed attempts leaves a terminal row in `plugin_event_deliveries`. Workers
also mark a crashed final attempt exhausted after its lease expires. Terminal
rows are retained for operator inspection. This release has no automatic replay
or pruning. Reconcile retained rows and review their retention in your
installation's database operations.

## Plugin installation schemas

Configure a local PostgreSQL URL for a dedicated plugin database in a
private regular file. If the database is missing, the provisioner creates
it through PostgreSQL's maintenance database using the operator login's
`CREATEDB` privilege. An existing database must be empty or already have
the plugin installation registry. Core keeps its own database and roles.

```yaml
plugin_database:
  admin_dsn_file: plugin-postgres-admin.dsn
  credentials_directory: plugin-db-credentials
  installations:
    example.background.v1:
      jobs: true
```

With this block configured, `server --config cloud.yml extension install`
registers the extension with a disabled provider and provisions its schema.
A failed database step can be retried with the same approved manifest.
Provider activation reconciles the configured schema and credentials again. Set
`database_jobs: true` on an extension to apply the built-in job migration.
For a deployment reconciliation, run:

```sh
server --config cloud.yml plugin-database sync
```

The command reconciles configured extensions, identity-plugin instances and
explicit installations from `plugin_database.installations`. To provision an
individual installation, run `server --config cloud.yml plugin-database
provision INSTALLATION`. Add `--jobs` when it needs the built-in job tables.

Each installation receives one schema, a migration login that owns that
schema, and a runtime login restricted to table DML and sequence usage in
that schema. The command returns the schema and the paths of `runtime.dsn`
and `migration.dsn`. Mount only the runtime file into the plugin. Give the
migration file to the plugin's migration process. Keep the administrator
file and the private credential state in the deployment environment.

Repeated provisioning preserves credentials and job migration state. If
PostgreSQL committed before the mountable files were written, repeating
the command republishes them from private state. A missing credential record
for a previously registered installation requires operator recovery.

### Recover a plugin database

Schedule an encrypted off-host copy of the complete plugin database, its
PostgreSQL global roles with their password verifiers, and the private
`credentials_directory`. Take these as one recovery set while plugin
provisioning and credential changes are paused. Keep the corresponding
configuration, release and operator authentication available for recovery.
The database contains the schema registry and IDs that tie the credentials to
the installations. A table-only dump cannot recover those bindings.

For logical backups, send the output of `pg_dumpall --globals-only`,
`pg_dump --format=custom` for the plugin database and a tar stream of the
private directory straight into `age` with the approved recovery recipient.
The globals capture includes cluster-wide roles. Restrict its backup key
and access to operators for that PostgreSQL instance. Publish a recovery
set after all three streams succeed, and store the decryption identity
separately from both backup hosts.

Restore into an isolated PostgreSQL instance with a fresh administrative
login. Restore globals before the database. Use `pg_restore --create` so
the database-level grants and role search paths are recovered. Restore the
private files with their ownership and modes, point `admin_dsn_file` at
the restored database, then run `plugin-database sync` to reissue the DSN
files for the restored endpoint using the same credentials. Verify native
runtime login, known data and cross-schema denial before opening traffic.
`just test-plugin-database-recovery` exercises this sequence with Docker,
PostgreSQL 19, `psql`, `age` and `jq`.

## Greenfield schema checks

Use PostgreSQL 19 server and client tools. Run `bash tools/test-plugin-schemas.sh`
from the Cloud repository with sibling checkouts in `../cloud-plugins` or
pass `--plugins /path/to/cloud-plugins`. It uses an isolated disposable Docker
cluster. The SQL fixtures verify startup, rejected writes and logical restore
for the private stores, Billing, Stripe, CMS, runtime and SDK fixtures.
The Core sandbox runs the transaction tests under `providers/postgres/tests/sql`.

Migrations 77–81 require a coordinated cutover. Stop old readers and writers,
take a verified backup and reconcile any legacy team grants with scoped IAM
groups before upgrading. No implicit grant conversion occurs. Check existing
organization memberships and direct grants separately for earlier departures.
A removal now revokes direct access throughout that organization, including
pre-existing workspace grants. Rejoining does not reinstate them.
Plan-only installations and offering instances use separate runner protocols
and cannot own the same onboarding receipt. Roll back by restoring the
pre-upgrade database together with the corresponding binary.

## Local Maylily IDs

A writer takes one 30-second timestamp window on demand. The primary assigns
one of 1,023 nonzero slots with `FOR UPDATE SKIP LOCKED`. The previous
window must have ended on the database clock. Legacy IDs use slot zero.
Each slot splits into five machine and five generator bits. The epoch is
2026-01-01 UTC with 41 elapsed millisecond bits and a 12-bit sequence.
Public IDs stay positive signed 64-bit values encoded as decimal strings.

Each independent store shares its generator across clones. Its one-connection
pool commits a claim independently with synchronous commit enabled. No business
transaction can roll it back. The process uses elapsed monotonic time from
the claim and Maylily reserves batches locally. Expiry, unavailable slots,
uncertain commits or sequence exhaustion fail closed. An abandoned window
cannot be reclaimed early. Plan for turnover as well as running writers
within each 30-second interval. Keep the primary clock synchronized.

The SQL helper `next_cloud_id()` only consumes a transaction-local
`cloud.candidate_id` set by the trusted Rust caller for a single offering,
customer invitation or setup instance. It cannot authorize a resource.
Direct SQL integrations must supply a fresh candidate for each creation.
Gaps are expected. IDs have no global commit-order guarantee. Use the
operation cursor for event replay. Migration 83 uses stored times for queue
age, build ordering and invitation pages, with IDs as tie breakers.

### Coordinated upgrade and recovery

1. Stop all old writers including workers and config services. Drain their
   connections and verify the backup before applying migrations 82 and 83.
   Window-based writers and the legacy database clock require different
   schemas. The queue timestamp backfill updates existing operations and
   builds, so allow maintenance time for those tables.
2. Apply the documented operator grant on `public.claim_maylily_window()`
   for the configuration login and verify it with `has_function_privilege`.
   API and worker grants are installed by the migration. Start the new
   processes only after verifying the schema and permissions.
3. Before restoring or promoting an asynchronous replica, fence the former
   primary and **all** old writers. A restored slot table can predate acknowledged
   windows. Establish an upper bound on the former primary's last grant time
   from a trusted clock, including possible clock skew. Keep writes stopped
   until the new primary clock is past that bound plus 30 seconds. If the
   bound is unknown, reconcile durable grants before enabling writes.
   Never combine IDs from independently writable clones.
4. Rolling back requires a matched backup and binary. Reconcile external
   effects that occurred after the backup before restarting workers.
