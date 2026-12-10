# PostgreSQL plugin event queue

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
