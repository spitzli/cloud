CREATE TABLE workload_service_accounts (
    workspace bigint NOT NULL REFERENCES organizations,
    id bigint NOT NULL REFERENCES principals,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
    disabled_at timestamptz,
    PRIMARY KEY (workspace,id),
    UNIQUE (id)
);

CREATE UNIQUE INDEX workload_active_service_account_name
    ON workload_service_accounts (workspace,lower(btrim(name))) WHERE disabled_at IS NULL;

CREATE TABLE workload_identity_providers (
    workspace bigint NOT NULL REFERENCES organizations,
    id bigint NOT NULL CHECK (id > 0),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
    kind text NOT NULL DEFAULT 'github-actions' CHECK (kind='github-actions'),
    audience text NOT NULL UNIQUE CHECK (audience ~ '^urn:spitzli:workload:[0-9a-f]{48}$'),
    disabled_at timestamptz,
    PRIMARY KEY (workspace,id)
);

CREATE UNIQUE INDEX workload_active_identity_provider_name
    ON workload_identity_providers (workspace,lower(btrim(name))) WHERE disabled_at IS NULL;

CREATE TABLE workload_identity_bindings (
    workspace bigint NOT NULL,
    id bigint NOT NULL CHECK (id > 0),
    service_account bigint NOT NULL,
    provider bigint NOT NULL,
    repository_owner_id text NOT NULL CHECK (
        repository_owner_id ~ '^[1-9][0-9]{0,19}$' AND repository_owner_id::numeric <= 18446744073709551615
    ),
    repository_id text NOT NULL CHECK (
        repository_id ~ '^[1-9][0-9]{0,19}$' AND repository_id::numeric <= 18446744073709551615
    ),
    subject text NOT NULL CHECK (subject ~ '^repo:[!-~]{1,250}$' AND position('*' in subject)=0),
    disabled_at timestamptz,
    PRIMARY KEY (workspace,id),
    FOREIGN KEY (workspace,service_account) REFERENCES workload_service_accounts (workspace,id),
    FOREIGN KEY (workspace,provider) REFERENCES workload_identity_providers (workspace,id)
);

CREATE UNIQUE INDEX workload_active_identity_binding
    ON workload_identity_bindings (workspace,service_account,provider,repository_owner_id,repository_id,subject)
    WHERE disabled_at IS NULL;

CREATE TABLE workload_identity_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace bigint NOT NULL REFERENCES organizations,
    actor bigint NOT NULL REFERENCES principals,
    resource_kind text NOT NULL CHECK (resource_kind IN ('service-account','provider','binding')),
    resource bigint NOT NULL CHECK (resource > 0),
    action text NOT NULL CHECK (action IN ('created','disabled')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE workload_service_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE workload_identity_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE workload_identity_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE workload_identity_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON workload_service_accounts, workload_identity_providers, workload_identity_bindings TO spitzli_api;

CREATE POLICY workload_service_account_owner ON workload_service_accounts FOR SELECT TO spitzli_api
    USING (public.workspace_is_owner(workspace));
CREATE POLICY workload_identity_provider_owner ON workload_identity_providers FOR SELECT TO spitzli_api
    USING (public.workspace_is_owner(workspace));
CREATE POLICY workload_identity_binding_owner ON workload_identity_bindings FOR SELECT TO spitzli_api
    USING (public.workspace_is_owner(workspace));

CREATE FUNCTION create_workload_service_account(workspace_id bigint, account_id bigint, display_name text, correlation text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN -1; END IF;
    IF EXISTS (
        SELECT 1 FROM public.workload_service_accounts
        WHERE workspace=$1 AND lower(btrim(name))=lower(btrim($3)) AND disabled_at IS NULL
    ) THEN RETURN 0; END IF;
    IF (
        SELECT count(*) FROM public.workload_service_accounts WHERE workspace=$1 AND disabled_at IS NULL
    ) >= 32 THEN RETURN -2; END IF;

    INSERT INTO public.principals (id,kind) VALUES ($2,'service');
    INSERT INTO public.workload_service_accounts (workspace,id,name) VALUES ($1,$2,btrim($3));
    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'service-account',$2,'created',$4);
    RETURN 1;
END;
$$;

CREATE FUNCTION create_workload_identity_provider(
    workspace_id bigint, provider_id bigint, display_name text, exchange_audience text, correlation text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN -1; END IF;
    IF (
        SELECT count(*) FROM public.workload_identity_providers WHERE workspace=$1 AND disabled_at IS NULL
    ) >= 32 THEN RETURN -2; END IF;
    INSERT INTO public.workload_identity_providers (workspace,id,name,audience)
        VALUES ($1,$2,btrim($3),$4) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;

    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'provider',$2,'created',$5);
    RETURN 1;
END;
$$;

CREATE FUNCTION create_workload_identity_binding(
    workspace_id bigint, binding_id bigint, service_account_id bigint, provider_id bigint,
    owner_claim text, repo_claim text, subject_claim text, correlation text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN -1; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.workload_service_accounts WHERE (workspace,id)=($1,$3) AND disabled_at IS NULL
    ) OR NOT EXISTS (
        SELECT 1 FROM public.workload_identity_providers WHERE (workspace,id)=($1,$4) AND disabled_at IS NULL
    ) THEN RETURN -1; END IF;
    IF (
        SELECT count(*) FROM public.workload_identity_bindings WHERE workspace=$1 AND disabled_at IS NULL
    ) >= 32 THEN RETURN -2; END IF;

    INSERT INTO public.workload_identity_bindings
        (workspace,id,service_account,provider,repository_owner_id,repository_id,subject)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;

    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'binding',$2,'created',$8);
    RETURN 1;
END;
$$;

CREATE FUNCTION disable_workload_identity(workspace_id bigint, resource_id bigint, resource_type text, correlation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    caller bigint;
    disabled timestamptz := clock_timestamp();
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN false; END IF;
    caller := public.workspace_account_principal();

    CASE $3
    WHEN 'service-account' THEN
        UPDATE public.workload_service_accounts SET disabled_at=disabled
            WHERE (workspace,id)=($1,$2) AND disabled_at IS NULL;
        IF NOT FOUND THEN
            RETURN EXISTS (SELECT 1 FROM public.workload_service_accounts WHERE (workspace,id)=($1,$2));
        END IF;
    WHEN 'provider' THEN
        UPDATE public.workload_identity_providers SET disabled_at=disabled
            WHERE (workspace,id)=($1,$2) AND disabled_at IS NULL;
        IF NOT FOUND THEN
            RETURN EXISTS (SELECT 1 FROM public.workload_identity_providers WHERE (workspace,id)=($1,$2));
        END IF;
    WHEN 'binding' THEN
        UPDATE public.workload_identity_bindings SET disabled_at=disabled
            WHERE (workspace,id)=($1,$2) AND disabled_at IS NULL;
        IF NOT FOUND THEN
            RETURN EXISTS (SELECT 1 FROM public.workload_identity_bindings WHERE (workspace,id)=($1,$2));
        END IF;
    ELSE RETURN false;
    END CASE;

    WITH revoked AS (
        UPDATE public.workload_identity_bindings SET disabled_at=disabled
        WHERE workspace=$1 AND disabled_at IS NULL
            AND (($3='service-account' AND service_account=$2) OR ($3='provider' AND provider=$2))
        RETURNING id
    )
    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        SELECT $1,caller,'binding',id,'disabled',$4 FROM revoked;

    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,caller,$3,$2,'disabled',$4);
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
    create_workload_service_account(bigint,bigint,text,text),
    create_workload_identity_provider(bigint,bigint,text,text,text),
    create_workload_identity_binding(bigint,bigint,bigint,bigint,text,text,text,text),
    disable_workload_identity(bigint,bigint,text,text)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    create_workload_service_account(bigint,bigint,text,text),
    create_workload_identity_provider(bigint,bigint,text,text,text),
    create_workload_identity_binding(bigint,bigint,bigint,bigint,text,text,text,text),
    disable_workload_identity(bigint,bigint,text,text)
    TO spitzli_api;
