-- Apply as the table owner after creating both optional NOLOGIN groups.
GRANT USAGE ON SCHEMA public TO spitzli_event_relay, spitzli_queue_consumer;
GRANT SELECT ON cloud_schema TO spitzli_event_relay, spitzli_queue_consumer;
GRANT SELECT, DELETE ON plugin_event_outbox TO spitzli_event_relay;
GRANT UPDATE (attempt, available_at) ON plugin_event_outbox TO spitzli_event_relay;
GRANT INSERT (message_id, topic, payload, payload_digest),
      SELECT (message_id, topic, payload_digest) ON plugin_queue_messages TO spitzli_event_relay;
GRANT SELECT, UPDATE (attempt, available_at, leased, payload)
    ON plugin_queue_messages TO spitzli_queue_consumer;
