CREATE TABLE plugin_queue_messages (
    message_id text PRIMARY KEY CHECK (octet_length(message_id) BETWEEN 1 AND 128),
    topic text NOT NULL CHECK (octet_length(topic) BETWEEN 1 AND 128),
    payload bytea,
    payload_digest bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt bigint NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    leased boolean NOT NULL DEFAULT false,
    CHECK (payload IS NULL OR
        (octet_length(payload) BETWEEN 1 AND 262144 AND sha256(payload) = payload_digest)),
    CHECK (NOT leased OR (payload IS NOT NULL AND attempt > 0))
);
CREATE INDEX plugin_queue_due ON plugin_queue_messages (available_at, message_id)
    WHERE payload IS NOT NULL;
ALTER TABLE plugin_queue_messages ENABLE ROW LEVEL SECURITY;

-- Optional system roles can be provisioned after migrating. Column grants
-- described in the provider README distinguish publishers from consumers.
CREATE POLICY plugin_queue_publish ON plugin_queue_messages FOR INSERT
    WITH CHECK (pg_has_role(current_user, to_regrole('spitzli_event_relay'), 'USAGE')
                AND payload IS NOT NULL AND NOT leased AND attempt = 0);
CREATE POLICY plugin_queue_read ON plugin_queue_messages FOR SELECT
    USING (pg_has_role(current_user, to_regrole('spitzli_event_relay'), 'USAGE')
           OR pg_has_role(current_user, to_regrole('spitzli_queue_consumer'), 'USAGE'));
CREATE POLICY plugin_queue_consume ON plugin_queue_messages FOR UPDATE
    USING (pg_has_role(current_user, to_regrole('spitzli_queue_consumer'), 'USAGE') AND payload IS NOT NULL)
    WITH CHECK (pg_has_role(current_user, to_regrole('spitzli_queue_consumer'), 'USAGE'));
