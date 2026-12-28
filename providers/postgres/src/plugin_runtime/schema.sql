-- Applied inside one already provisioned plugin installation. A separate
-- checksum keeps the original jobs migration and its backup path compatible.
CREATE TABLE spitzli_runtime_identity (
    singleton boolean PRIMARY KEY CHECK(singleton),
    installation text NOT NULL,
    runtime_role name NOT NULL
);
CREATE TABLE spitzli_runtime_records (
    project bigint NOT NULL CHECK(project>0),
    key text COLLATE "C" NOT NULL CHECK(octet_length(key) BETWEEN 1 AND 128),
    revision bigint NOT NULL CHECK(revision>0),
    document jsonb,
    written_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project,key)
);
CREATE TABLE spitzli_runtime_receipts (
    project bigint NOT NULL CHECK(project>0),
    operation_id text NOT NULL,
    action text NOT NULL,
    request_id text NOT NULL,
    digest bytea NOT NULL CHECK(octet_length(digest)=32),
    result jsonb NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project,operation_id)
);
CREATE TABLE spitzli_runtime_schedules (
    project bigint NOT NULL CHECK(project>0),
    id text COLLATE "C" NOT NULL,
    revision bigint NOT NULL CHECK(revision>0),
    kind text NOT NULL,
    request_id text NOT NULL,
    payload bytea CHECK(octet_length(payload)<=65536),
    interval_seconds integer NOT NULL CHECK(interval_seconds=0 OR interval_seconds BETWEEN 60 AND 31536000),
    cron text CHECK(cron IS NULL OR (octet_length(cron)<=128 AND interval_seconds=0)),
    next_run bigint,
    PRIMARY KEY (project,id),
    CHECK ((next_run IS NULL) = (payload IS NULL))
);
CREATE INDEX spitzli_runtime_schedules_due ON spitzli_runtime_schedules(project, next_run) WHERE next_run IS NOT NULL;

-- Existing provider::jobs workers continue to use their normal claim and
-- finish calls. Keep the payload only on failure, never on cancellation.
ALTER TABLE spitzli_plugin_jobs
    ADD COLUMN cancelled boolean NOT NULL DEFAULT false,
    ADD COLUMN original_id text,
    ADD COLUMN retried_as text,
    ADD COLUMN dead_payload bytea,
    ADD COLUMN failed_at timestamptz;
CREATE FUNCTION spitzli_runtime_archive_failure() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF OLD.state='pending' AND NEW.state='failed' AND NOT NEW.cancelled THEN
        NEW.dead_payload := OLD.payload;
        NEW.failed_at := clock_timestamp();
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER spitzli_runtime_archive_failure BEFORE UPDATE OF state ON spitzli_plugin_jobs
    FOR EACH ROW EXECUTE FUNCTION spitzli_runtime_archive_failure();
CREATE INDEX spitzli_runtime_failures ON spitzli_plugin_jobs(project,failed_at) WHERE dead_payload IS NOT NULL;
CREATE TABLE spitzli_runtime_webhooks (
    project bigint NOT NULL CHECK(project>0),
    endpoint text NOT NULL,
    event_id text NOT NULL,
    digest bytea NOT NULL CHECK(octet_length(digest)=32),
    job_id text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (project,endpoint,event_id),
    FOREIGN KEY(project,job_id) REFERENCES spitzli_plugin_jobs(project,job_id)
);
