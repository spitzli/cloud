ALTER TABLE installation_config DROP CONSTRAINT installation_config_settings_check;
ALTER TABLE installation_config ADD CONSTRAINT installation_config_settings_check CHECK (
    jsonb_typeof(settings) = 'object'
    AND settings - 'file_storage' - 'worker_concurrency' - 'plugin_events' - 'smtp' = '{}'::jsonb
    AND (settings->'file_storage' IS NULL OR jsonb_typeof(settings->'file_storage') IN ('object','null'))
    AND (settings->>'worker_concurrency' IS NULL OR (jsonb_typeof(settings->'worker_concurrency') = 'number' AND settings->>'worker_concurrency' ~ '^[1-8]$'))
    AND (settings->>'plugin_events' IS NULL OR jsonb_typeof(settings->'plugin_events') = 'boolean')
    AND (settings->>'smtp' IS NULL OR (jsonb_typeof(settings->'smtp') = 'object'
        AND (settings->'smtp'->>'credential_ref' IS NULL OR (jsonb_typeof(settings->'smtp'->'credential_ref')='string' AND settings->'smtp'->>'credential_ref' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'))
        AND (settings->'smtp') - 'host' - 'port' - 'tls' - 'sender_address' - 'sender_name' - 'credential_ref' = '{}'::jsonb))
);

DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='spitzli_mail') THEN
        CREATE ROLE spitzli_mail NOLOGIN;
    END IF;
END $$;

CREATE TABLE mail_delivery (
    id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{32}$'),
    caller text NOT NULL,
    idempotency_key text NOT NULL,
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
    key_id text NOT NULL,
    payload bytea CHECK (octet_length(payload)<=98304),
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','sending','accepted','failed','unknown')),
    added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_until timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    UNIQUE (caller, idempotency_key),
    CHECK ((state IN ('queued','sending')) = (payload IS NOT NULL)),
    CHECK ((state='sending') = (lease_until IS NOT NULL))
);
CREATE INDEX mail_delivery_due ON mail_delivery (due_at,id) WHERE state='queued';
CREATE INDEX mail_delivery_rate ON mail_delivery (caller,added_at);
GRANT USAGE ON SCHEMA public TO spitzli_mail;
GRANT SELECT ON cloud_schema,installation_config TO spitzli_mail;
ALTER TABLE mail_delivery ENABLE ROW LEVEL SECURITY;
CREATE POLICY mail_service ON mail_delivery FOR ALL TO spitzli_mail USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON mail_delivery TO spitzli_mail;
