CREATE TABLE file_areas (
    workspace bigint NOT NULL REFERENCES organizations (id),
    id bigint NOT NULL CHECK (id > 0),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 96 AND name = btrim(name) AND name !~ '[[:cntrl:]]'),
    backend text NOT NULL CHECK (backend IN ('sftp', 's3')),
    backend_instance text NOT NULL CHECK (backend_instance ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
    assigned_root text NOT NULL CHECK (
        char_length(assigned_root) <= 512
        AND (assigned_root = '/' OR assigned_root ~ '^(/[a-zA-Z0-9_.-]+)+$')
        AND assigned_root !~ '(^|/)[.]{1,2}(/|$)'
    ),
    credential_ref text NOT NULL UNIQUE CHECK (credential_ref ~ '^[a-z0-9][a-z0-9_.-]{0,62}$'),
    quota_bytes bigint NOT NULL CHECK (quota_bytes > 0),
    PRIMARY KEY (workspace, id),
    UNIQUE (workspace, name),
    UNIQUE (backend, backend_instance, assigned_root)
);

ALTER TABLE file_areas ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_owned_file_areas ON file_areas
    FOR SELECT TO spitzli_api USING (public.workspace_is_owner(workspace));
GRANT SELECT (workspace, id, name, backend, quota_bytes) ON file_areas TO spitzli_api;

CREATE TABLE file_area_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    workspace bigint NOT NULL CHECK (workspace > 0),
    area bigint CHECK (area > 0),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    actor bigint,
    operator name,
    action text NOT NULL,
    allowed boolean NOT NULL,
    CHECK (
        (action = 'register' AND actor IS NULL AND operator IS NOT NULL AND area IS NOT NULL AND allowed)
        OR (action = 'list' AND actor IS NOT NULL AND operator IS NULL AND area IS NULL)
        OR (action = 'get' AND actor IS NOT NULL AND operator IS NULL AND area IS NOT NULL)
    )
);
CREATE INDEX file_area_audit_workspace ON file_area_audit (workspace, at);
CREATE INDEX file_area_audit_denial_budget ON file_area_audit (actor, at)
    WHERE NOT allowed;

CREATE FUNCTION audit_file_area_read(workspace_id bigint, area_id bigint, correlation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    principal_id bigint := public.workspace_account_principal();
    permitted boolean;
BEGIN
    IF principal_id IS NULL THEN RETURN false; END IF;
    permitted := public.workspace_is_owner($1) AND ($2 IS NULL OR EXISTS (
        SELECT 1 FROM public.file_areas a WHERE a.workspace=$1 AND a.id=$2
    ));
    IF NOT permitted THEN
        -- Bound writes from repeated unauthorized lookups even across API replicas.
        PERFORM pg_advisory_xact_lock(39405056, hashint8(principal_id));
        IF (SELECT count(*) FROM (
            SELECT 1 FROM public.file_area_audit
            WHERE actor=principal_id AND NOT allowed AND at>statement_timestamp()-interval '1 minute'
            LIMIT 32
        ) AS recent) >= 32 THEN RETURN false; END IF;
    END IF;
    INSERT INTO public.file_area_audit (workspace, area, request_id, actor, action, allowed)
    VALUES ($1, $2, $3, principal_id, CASE WHEN $2 IS NULL THEN 'list' ELSE 'get' END, permitted);
    RETURN permitted;
END;
$$;
REVOKE ALL ON FUNCTION audit_file_area_read(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_file_area_read(bigint,bigint,text) TO spitzli_api;
