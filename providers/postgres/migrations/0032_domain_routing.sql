ALTER TABLE app_domains
    ADD COLUMN route_state text NOT NULL DEFAULT 'pending'
        CHECK (route_state IN ('pending','preparing','active','pausing','paused','retiring')),
    ADD COLUMN route_pause_reason text CHECK (route_pause_reason IN ('dns_missing','http_disabled')),
    ADD COLUMN route_due timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN route_lease timestamptz,
    ADD COLUMN route_attempts bigint NOT NULL DEFAULT 0 CHECK (route_attempts>=0),
    ADD CHECK (verified OR route_state='pending'),
    ADD CHECK ((route_state='pending') = (route_attempts=0));

CREATE INDEX app_domains_route_due ON app_domains (route_due,id) WHERE verified;
GRANT SELECT ON app_domains TO spitzli_worker;
CREATE POLICY worker_app_domains ON app_domains TO spitzli_worker USING (verified);
GRANT UPDATE (route_state,route_pause_reason,route_due,route_lease,route_attempts), DELETE ON app_domains TO spitzli_worker;
GRANT UPDATE (route_state,route_due) ON app_domains TO spitzli_api;
CREATE POLICY api_domain_delete_before_dispatch ON app_domains AS RESTRICTIVE
    FOR DELETE TO spitzli_api USING (route_state IN ('pending','paused'));

CREATE TABLE app_domain_routing_audit (
    domain bigint NOT NULL CHECK (domain>0),
    project bigint NOT NULL REFERENCES projects,
    attempt bigint NOT NULL CHECK (attempt>0),
    state text NOT NULL CHECK (state IN ('active','paused','retired')),
    reason text,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (domain,attempt)
);
GRANT INSERT ON app_domain_routing_audit TO spitzli_worker;

CREATE OR REPLACE FUNCTION release_deleted_app_domains() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- Route admission locks the domain row before it can dispatch any edge
    -- work. Read the resulting state after acquiring the same row locks.
    PERFORM id FROM public.app_domains WHERE project=NEW.project AND app=NEW.id
        ORDER BY id FOR UPDATE;
    WITH released AS (
        DELETE FROM public.app_domains WHERE project=NEW.project AND app=NEW.id
            AND route_state IN ('pending','paused')
        RETURNING id
    ), retiring AS (
        UPDATE public.app_domains SET route_state='retiring',route_due=clock_timestamp()
            WHERE project=NEW.project AND app=NEW.id AND route_state IN ('preparing','active','pausing')
        RETURNING id
    ), changes AS (
        SELECT id,'apps.domains.released' AS action FROM released
        UNION ALL
        SELECT id,'apps.domains.retiring' FROM retiring
    )
    INSERT INTO public.audit (project, actor, action, operation, app_domain)
    SELECT NEW.project, o.actor, changes.action, o.id, changes.id
    FROM changes
    JOIN public.operations o ON o.project=NEW.project AND o.app=NEW.id
        AND o.generation=NEW.generation AND o.action='apps.delete' AND o.state=3;
    RETURN NEW;
END;
$$;
