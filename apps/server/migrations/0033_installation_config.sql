CREATE TABLE installation_config (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL CHECK (revision > 0),
    settings jsonb NOT NULL CHECK (
        jsonb_typeof(settings) = 'object'
        AND settings - 'file_storage' - 'worker_concurrency' = '{}'::jsonb
        AND (settings->'file_storage' IS NULL OR jsonb_typeof(settings->'file_storage') IN ('object','null'))
        AND (
            settings->>'worker_concurrency' IS NULL
            OR (jsonb_typeof(settings->'worker_concurrency') = 'number'
                AND settings->>'worker_concurrency' ~ '^[1-8]$')
        )
    ),
    last_import jsonb NOT NULL CHECK (jsonb_typeof(last_import) = 'object')
);

CREATE TABLE installation_config_audit (
    revision bigint PRIMARY KEY CHECK (revision > 0),
    actor name NOT NULL DEFAULT session_user,
    source text NOT NULL CHECK (source IN ('file','api')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    changed_sections text[] NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION save_installation_config(
    expected bigint, proposed jsonb, imported jsonb, change_source text,
    correlation text, sections text[]
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE next_revision bigint;
DECLARE previous jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(3940505266);
    SELECT file_config.settings->'file_storage' INTO previous
    FROM public.installation_config file_config WHERE singleton;
    -- Keep registered destinations immutable even if a trusted operator
    -- calls this function directly. Policy rules affect new placements.
    IF EXISTS (
        SELECT 1 FROM public.file_areas a
        CROSS JOIN LATERAL (
            SELECT previous->'backends'->a.backend_instance AS old,
                   proposed->'file_storage'->'backends'->a.backend_instance AS new
        ) dest
        WHERE dest.new->>'backend' IS DISTINCT FROM a.backend
          OR dest.new->'credentials'->a.credential_ref IS NULL
          OR (previous IS NOT NULL AND previous <> 'null'::jsonb AND (
            dest.old - 'credentials' - 'direct_transfer_ingress_drain_seconds'
                IS DISTINCT FROM dest.new - 'credentials' - 'direct_transfer_ingress_drain_seconds'
            OR dest.old->'credentials'->a.credential_ref IS DISTINCT FROM dest.new->'credentials'->a.credential_ref
          ))
    ) THEN
        RAISE EXCEPTION 'installation configuration would change a bound file area' USING ERRCODE='check_violation';
    END IF;
    IF expected = 0 THEN
        INSERT INTO public.installation_config (revision,settings,last_import)
        VALUES (1,proposed,imported) ON CONFLICT DO NOTHING
        RETURNING revision INTO next_revision;
    ELSE
        UPDATE public.installation_config SET revision=revision+1,settings=proposed,last_import=imported
        WHERE singleton AND revision=expected RETURNING revision INTO next_revision;
    END IF;
    IF next_revision IS NULL THEN RETURN NULL; END IF;
    INSERT INTO public.installation_config_audit (revision,source,request_id,changed_sections)
    VALUES (next_revision,change_source,correlation,sections);
    RETURN next_revision;
END;
$$;
REVOKE ALL ON FUNCTION save_installation_config(bigint,jsonb,jsonb,text,text,text[]) FROM PUBLIC;

CREATE FUNCTION installation_worker_concurrency() RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((settings->>'worker_concurrency')::integer,1) FROM public.installation_config WHERE singleton
$$;
REVOKE ALL ON FUNCTION installation_worker_concurrency() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION installation_worker_concurrency() TO spitzli_worker;

ALTER TABLE file_areas ADD COLUMN purpose text CHECK (purpose ~ '^[a-z0-9][a-z0-9_.-]{0,62}$');
GRANT SELECT (purpose) ON file_areas TO spitzli_api;

CREATE FUNCTION bound_file_destinations()
RETURNS TABLE (backend text, backend_instance text, assigned_root text, credential_ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT DISTINCT backend,backend_instance,assigned_root,credential_ref FROM public.file_areas
$$;
REVOKE ALL ON FUNCTION bound_file_destinations() FROM PUBLIC;
