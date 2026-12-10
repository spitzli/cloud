CREATE TABLE plugin_event_outbox (
    operation bigint PRIMARY KEY CHECK (operation > 0),
    project bigint NOT NULL CHECK (project > 0),
    app bigint NOT NULL CHECK (app > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt bigint NOT NULL DEFAULT 0 CHECK (attempt >= 0)
);

CREATE INDEX plugin_event_outbox_due ON plugin_event_outbox (available_at, operation);
ALTER TABLE plugin_event_outbox ENABLE ROW LEVEL SECURITY;
GRANT INSERT (operation, project, app) ON plugin_event_outbox TO spitzli_worker;

ALTER TABLE installation_config DROP CONSTRAINT installation_config_settings_check;
ALTER TABLE installation_config ADD CONSTRAINT installation_config_settings_check CHECK (
    jsonb_typeof(settings) = 'object'
    AND settings - 'file_storage' - 'worker_concurrency' - 'plugin_events' = '{}'::jsonb
    AND (settings->'file_storage' IS NULL OR jsonb_typeof(settings->'file_storage') IN ('object','null'))
    AND (
        settings->>'worker_concurrency' IS NULL
        OR (jsonb_typeof(settings->'worker_concurrency') = 'number'
            AND settings->>'worker_concurrency' ~ '^[1-8]$')
    )
    AND (settings->>'plugin_events' IS NULL OR jsonb_typeof(settings->'plugin_events') = 'boolean')
);

CREATE FUNCTION plugin_events_enabled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((
        SELECT (settings->>'plugin_events')::boolean FROM public.installation_config WHERE singleton
    ), false)
$$;
REVOKE ALL ON FUNCTION plugin_events_enabled() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION plugin_events_enabled() TO spitzli_worker;

CREATE FUNCTION should_emit_app_provisioned(project_id bigint, operation_id bigint, app_id bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT public.plugin_events_enabled() AND EXISTS (
        SELECT 1 FROM public.operations o
        JOIN public.apps a ON (a.project, a.id) = (o.project, o.app)
        WHERE (o.project, o.id, o.app) = (project_id, operation_id, app_id)
          AND o.action <> 'apps.delete' AND o.state = 3
          AND a.state = 2 AND a.generation = o.generation AND a.observed_generation = o.generation
          AND NOT EXISTS (
              SELECT 1 FROM public.operations earlier
              WHERE (earlier.project, earlier.app) = (o.project, o.app)
                AND earlier.generation < o.generation
                AND earlier.state = 3 AND earlier.action <> 'apps.delete'
          )
    )
$$;
REVOKE ALL ON FUNCTION should_emit_app_provisioned(bigint,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION should_emit_app_provisioned(bigint,bigint,bigint) TO spitzli_worker;

CREATE POLICY plugin_event_worker ON plugin_event_outbox FOR INSERT TO spitzli_worker
    WITH CHECK (public.should_emit_app_provisioned(project, operation, app));
-- Deployment grants this table to the separate relay role when enabling
-- RabbitMQ. Existing installations can apply the migration without that role.
CREATE POLICY plugin_event_relay ON plugin_event_outbox FOR ALL
    USING (pg_has_role(current_user, to_regrole('spitzli_event_relay'), 'USAGE'))
    WITH CHECK (pg_has_role(current_user, to_regrole('spitzli_event_relay'), 'USAGE'));
