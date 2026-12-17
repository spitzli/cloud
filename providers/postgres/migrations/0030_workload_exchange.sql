ALTER TABLE projects ADD UNIQUE (organization,id);

CREATE TABLE workload_identity_grants (
    workspace bigint NOT NULL,
    binding bigint NOT NULL,
    project bigint NOT NULL,
    disabled_at timestamptz,
    PRIMARY KEY (workspace,binding),
    FOREIGN KEY (workspace,binding) REFERENCES workload_identity_bindings (workspace,id),
    FOREIGN KEY (workspace,project) REFERENCES projects (organization,id)
);

CREATE TABLE workload_identity_tokens (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
    assertion_hash bytea NOT NULL UNIQUE CHECK (octet_length(assertion_hash)=32),
    assertion_id_hash bytea NOT NULL UNIQUE CHECK (octet_length(assertion_id_hash)=32),
    workspace bigint NOT NULL,
    binding bigint NOT NULL,
    expires_at timestamptz NOT NULL,
    assertion_expires_at timestamptz NOT NULL CHECK (expires_at<=assertion_expires_at),
    FOREIGN KEY (workspace,binding) REFERENCES workload_identity_grants (workspace,binding)
);
CREATE INDEX workload_token_expiration ON workload_identity_tokens (assertion_expires_at);
CREATE INDEX workload_token_active ON workload_identity_tokens (workspace,expires_at);

CREATE TABLE workload_exchange_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace bigint NOT NULL,
    binding bigint NOT NULL,
    service_account bigint NOT NULL REFERENCES principals,
    project bigint NOT NULL REFERENCES projects,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (workspace,binding) REFERENCES workload_identity_bindings (workspace,id)
);

ALTER TABLE workload_identity_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE workload_identity_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE workload_exchange_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON workload_identity_grants TO spitzli_api;
CREATE POLICY workload_grant_owner ON workload_identity_grants FOR SELECT TO spitzli_api
    USING (public.workspace_is_owner(workspace));

ALTER TABLE workload_identity_audit
    DROP CONSTRAINT workload_identity_audit_resource_kind_check,
    ADD CHECK (resource_kind IN ('service-account','provider','binding','project-grant'));

CREATE FUNCTION grant_workload_project(workspace_id bigint, binding_id bigint, project_id bigint, correlation text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE prior public.workload_identity_grants%ROWTYPE;
BEGIN
    IF NOT public.lock_owned_workspace($1) OR NOT EXISTS (
        SELECT 1 FROM public.projects WHERE (organization,id)=($1,$3)
    ) OR NOT EXISTS (
        SELECT 1 FROM public.workload_identity_bindings b
          JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
          JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
        WHERE (b.workspace,b.id)=($1,$2)
          AND b.disabled_at IS NULL AND s.disabled_at IS NULL AND p.disabled_at IS NULL
    ) THEN RETURN -1; END IF;

    SELECT * INTO prior FROM public.workload_identity_grants WHERE (workspace,binding)=($1,$2);
    IF FOUND THEN
        IF prior.project=$3 AND prior.disabled_at IS NULL THEN RETURN 1; END IF;
        RETURN 0;
    END IF;

    INSERT INTO public.workload_identity_grants (workspace,binding,project) VALUES ($1,$2,$3);
    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'project-grant',$2,'created',$4);
    RETURN 1;
END;
$$;

CREATE FUNCTION revoke_workload_project(workspace_id bigint, binding_id bigint, correlation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN false; END IF;
    UPDATE public.workload_identity_grants SET disabled_at=clock_timestamp()
        WHERE (workspace,binding)=($1,$2) AND disabled_at IS NULL;
    IF NOT FOUND THEN
        RETURN EXISTS (SELECT 1 FROM public.workload_identity_grants WHERE (workspace,binding)=($1,$2));
    END IF;

    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'project-grant',$2,'disabled',$3);
    RETURN true;
END;
$$;

CREATE FUNCTION workload_exchange_audience(workspace_id bigint, provider_id bigint, binding_id bigint)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT p.audience FROM public.workload_identity_providers p
      JOIN public.workload_identity_bindings b ON (b.workspace,b.provider)=(p.workspace,p.id)
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
      JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(b.workspace,b.id)
    WHERE (p.workspace,p.id,b.id)=($1,$2,$3)
      AND p.disabled_at IS NULL AND b.disabled_at IS NULL AND s.disabled_at IS NULL AND g.disabled_at IS NULL;
$$;

CREATE FUNCTION issue_workload_token(
    workspace_id bigint, provider_id bigint, binding_id bigint, verified_audience text,
    verified_owner text, verified_repo text, verified_subject text, assertion_expiry bigint,
    assertion_digest bytea, assertion_id_digest bytea, token_digest bytea, correlation text
) RETURNS TABLE (project_id bigint, lifetime bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    account bigint;
    target bigint;
    assertion_end timestamptz;
    token_end timestamptz;
BEGIN
    PERFORM id FROM public.organizations WHERE id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;

    SELECT s.id,g.project INTO account,target FROM public.workload_identity_bindings b
      JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
      JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(b.workspace,b.id)
    WHERE (b.workspace,b.provider,b.id,p.audience)=($1,$2,$3,$4)
      AND (b.repository_owner_id,b.repository_id,b.subject)=($5,$6,$7)
      AND b.disabled_at IS NULL AND p.disabled_at IS NULL AND s.disabled_at IS NULL AND g.disabled_at IS NULL;
    IF NOT FOUND THEN RETURN; END IF;

    assertion_end := to_timestamp($8);
    IF assertion_end <= clock_timestamp()+interval '1 second'
        OR assertion_end > clock_timestamp()+interval '10 minutes' THEN RETURN; END IF;
    token_end := least(assertion_end,clock_timestamp()+interval '2 minutes');

    IF EXISTS (SELECT 1 FROM public.workload_identity_tokens t
        WHERE (t.assertion_hash=$9 OR t.assertion_id_hash=$10)
          AND t.assertion_expires_at>clock_timestamp()) THEN RETURN; END IF;
    IF (SELECT count(*) FROM public.workload_identity_tokens t
        WHERE t.workspace=$1 AND t.assertion_expires_at>clock_timestamp()) >= 128 THEN
        RAISE EXCEPTION 'workload token exchange is at capacity' USING ERRCODE='53400';
    END IF;
    DELETE FROM public.workload_identity_tokens WHERE token_hash IN (
        SELECT t.token_hash FROM public.workload_identity_tokens t
        WHERE t.assertion_expires_at<=clock_timestamp()
        ORDER BY t.assertion_expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
    );
    INSERT INTO public.workload_identity_tokens
        (token_hash,assertion_hash,assertion_id_hash,workspace,binding,expires_at,assertion_expires_at)
        VALUES ($11,$9,$10,$1,$3,token_end,assertion_end) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    INSERT INTO public.workload_exchange_audit (workspace,binding,service_account,project,request_id)
        VALUES ($1,$3,account,target,$12);
    RETURN QUERY SELECT target,floor(extract(epoch FROM token_end-clock_timestamp()))::bigint;
END;
$$;

CREATE FUNCTION authorize_workload_app_list(token_digest bytea, project_id bigint)
RETURNS TABLE (workspace_id bigint, service_account_id bigint, binding_id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE target_workspace bigint;
BEGIN
    SELECT t.workspace INTO target_workspace FROM public.workload_identity_tokens t
      JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(t.workspace,t.binding)
    WHERE t.token_hash=$1 AND g.project=$2 AND t.expires_at>clock_timestamp();
    IF NOT FOUND THEN RETURN; END IF;
    -- Keep the authorization and the subsequent RLS-scoped app read ordered against revocation.
    PERFORM id FROM public.organizations WHERE id=target_workspace FOR SHARE;
    RETURN QUERY
        SELECT t.workspace,s.id,b.id FROM public.workload_identity_tokens t
          JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(t.workspace,t.binding)
          JOIN public.workload_identity_bindings b ON (b.workspace,b.id)=(g.workspace,g.binding)
          JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
          JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
        WHERE t.token_hash=$1 AND g.project=$2 AND t.expires_at>clock_timestamp()
          AND g.disabled_at IS NULL AND b.disabled_at IS NULL AND s.disabled_at IS NULL AND p.disabled_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION
    grant_workload_project(bigint,bigint,bigint,text),
    revoke_workload_project(bigint,bigint,text),
    workload_exchange_audience(bigint,bigint,bigint),
    issue_workload_token(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text),
    authorize_workload_app_list(bytea,bigint)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
    grant_workload_project(bigint,bigint,bigint,text),
    revoke_workload_project(bigint,bigint,text),
    workload_exchange_audience(bigint,bigint,bigint),
    issue_workload_token(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text),
    authorize_workload_app_list(bytea,bigint)
    TO spitzli_api;
