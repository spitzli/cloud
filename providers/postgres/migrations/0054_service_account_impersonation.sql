CREATE TABLE iam_service_account_impersonators (
    workspace bigint NOT NULL,
    service_account bigint NOT NULL,
    project bigint NOT NULL,
    principal bigint NOT NULL REFERENCES principals,
    expires_at timestamptz NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    enabled boolean NOT NULL,
    PRIMARY KEY (workspace,service_account,project,principal),
    FOREIGN KEY (workspace,service_account) REFERENCES workload_service_accounts (workspace,id),
    FOREIGN KEY (project) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE iam_service_account_tokens (
    digest bytea PRIMARY KEY CHECK (octet_length(digest)=32),
    workspace bigint NOT NULL,
    service_account bigint NOT NULL,
    project bigint NOT NULL,
    issuer bigint NOT NULL,
    grant_revision bigint NOT NULL,
    expires_at timestamptz NOT NULL,
    audience text NOT NULL CHECK (audience='spitzli.workload.apps'),
    scope text NOT NULL CHECK (scope='apps.read'),
    FOREIGN KEY (workspace,service_account,project,issuer)
      REFERENCES iam_service_account_impersonators ON DELETE CASCADE
);

CREATE INDEX iam_service_account_tokens_workspace ON iam_service_account_tokens (workspace,expires_at);

CREATE TABLE iam_impersonation_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace bigint NOT NULL,
    service_account bigint NOT NULL,
    project bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    issuer bigint NOT NULL REFERENCES principals,
    event text NOT NULL CHECK (event IN ('granted','revoked','issued')),
    grant_revision bigint NOT NULL,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX iam_impersonation_audit_scope ON iam_impersonation_audit (workspace,service_account,id);

ALTER TABLE iam_service_account_impersonators ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_service_account_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_impersonation_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_service_account_impersonators,iam_service_account_tokens,iam_impersonation_audit FROM PUBLIC,spitzli_api;

CREATE FUNCTION iam_set_service_account_impersonator(
    target_workspace bigint, account_id bigint, project_id bigint, issuer_id bigint,
    expiry bigint, next_enabled boolean, correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    next_revision bigint;
BEGIN
    IF caller IS NULL OR NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.organization,p.id)=($1,$3) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.workload_service_accounts s
        WHERE (s.workspace,s.id)=($1,$2) AND ($6 IS FALSE OR s.disabled_at IS NULL) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;

    IF $6 THEN
        IF $5<=extract(epoch FROM statement_timestamp()) OR $5>253402300799 THEN RETURN -1; END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=($1,$4) AND m.revoked_at IS NULL AND p.kind='user'
        ) THEN RETURN NULL; END IF;
        INSERT INTO public.iam_service_account_impersonators (workspace,service_account,project,principal,expires_at,enabled)
            VALUES ($1,$2,$3,$4,to_timestamp($5),true)
            ON CONFLICT (workspace,service_account,project,principal) DO UPDATE
                SET expires_at=EXCLUDED.expires_at,enabled=true,revision=iam_service_account_impersonators.revision+1
            RETURNING revision INTO next_revision;
    ELSE
        UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
            WHERE (i.workspace,i.service_account,i.project,i.principal)=($1,$2,$3,$4) AND i.enabled
            RETURNING i.revision INTO next_revision;
        IF NOT FOUND THEN RETURN 0; END IF;
    END IF;
    INSERT INTO public.iam_impersonation_audit(workspace,service_account,project,actor,issuer,event,grant_revision,request_id)
        VALUES ($1,$2,$3,caller,$4,CASE WHEN $6 THEN 'granted' ELSE 'revoked' END,next_revision,$7);
    RETURN next_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_service_account_impersonator(bigint,bigint,bigint,bigint,bigint,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_set_service_account_impersonator(bigint,bigint,bigint,bigint,bigint,boolean,text) TO spitzli_api;

CREATE FUNCTION iam_issue_service_account_token(
    target_workspace bigint, account_id bigint, project_id bigint,
    credential_digest bytea, caller_expiry bigint, correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    current_grant public.iam_service_account_impersonators%ROWTYPE;
    expires timestamptz;
BEGIN
    IF caller IS NULL THEN RETURN NULL; END IF;
    -- Serialize membership, service-account state, scoped grants and transfers.
    PERFORM 1 FROM public.organizations w WHERE w.id=$1 FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.organization,p.id)=($1,$3) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT i.* INTO current_grant FROM public.iam_service_account_impersonators i
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(i.workspace,i.service_account)
      JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(i.workspace,i.principal)
      WHERE (i.workspace,i.service_account,i.project,i.principal)=($1,$2,$3,caller)
        AND i.enabled AND i.expires_at>clock_timestamp() AND s.disabled_at IS NULL AND m.revoked_at IS NULL
      FOR SHARE OF i,s,m;
    IF NOT FOUND THEN RETURN NULL; END IF;
    expires := LEAST(current_grant.expires_at,to_timestamp($5),clock_timestamp()+interval '2 minutes');
    IF expires<=clock_timestamp()+interval '1 second' THEN RETURN NULL; END IF;
    -- The workspace lock bounds concurrent issuance across API replicas.
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('service-account-issuance',$1));
    DELETE FROM public.iam_service_account_tokens t WHERE t.workspace=$1 AND t.expires_at<=clock_timestamp();
    IF (SELECT count(*) FROM public.iam_service_account_tokens t WHERE t.workspace=$1)>=128 THEN
        RETURN 0;
    END IF;
    INSERT INTO public.iam_service_account_tokens
        (digest,workspace,service_account,project,issuer,grant_revision,expires_at,audience,scope)
        VALUES($4,$1,$2,$3,caller,current_grant.revision,expires,'spitzli.workload.apps','apps.read');
    INSERT INTO public.iam_impersonation_audit(workspace,service_account,project,actor,issuer,event,grant_revision,request_id)
        VALUES ($1,$2,$3,caller,caller,'issued',current_grant.revision,$6);
    RETURN floor(extract(epoch FROM expires-clock_timestamp()))::bigint;
END;
$$;
REVOKE ALL ON FUNCTION iam_issue_service_account_token(bigint,bigint,bigint,bytea,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_issue_service_account_token(bigint,bigint,bigint,bytea,bigint,text) TO spitzli_api;

CREATE FUNCTION iam_authorize_service_account_read(credential_digest bytea,project_id bigint)
RETURNS TABLE (workspace_id bigint,service_account_id bigint,issuer bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    target_workspace bigint;
BEGIN
    SELECT t.workspace INTO target_workspace FROM public.iam_service_account_tokens t
      WHERE t.digest=$1 AND t.project=$2 AND t.expires_at>clock_timestamp();
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=target_workspace FOR SHARE;
    RETURN QUERY SELECT t.workspace,t.service_account,t.issuer
      FROM public.iam_service_account_tokens t
      JOIN public.iam_service_account_impersonators i
        ON (i.workspace,i.service_account,i.project,i.principal,i.revision)
           =(t.workspace,t.service_account,t.project,t.issuer,t.grant_revision)
      JOIN public.projects p ON (p.organization,p.id)=(t.workspace,t.project)
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(t.workspace,t.service_account)
      JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(t.workspace,t.issuer)
      WHERE t.digest=$1 AND t.project=$2 AND t.expires_at>clock_timestamp()
        AND t.audience='spitzli.workload.apps' AND t.scope='apps.read'
        AND i.enabled AND i.expires_at>clock_timestamp() AND s.disabled_at IS NULL AND m.revoked_at IS NULL
      FOR SHARE OF p,i,s,m;
END;
$$;
REVOKE ALL ON FUNCTION iam_authorize_service_account_read(bytea,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_authorize_service_account_read(bytea,bigint) TO spitzli_api;

CREATE FUNCTION iam_revoke_transferred_impersonation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
            WHERE i.project=OLD.id AND i.enabled;
    ELSIF TG_TABLE_NAME='workspace_ownership' THEN
        UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
            WHERE i.workspace=OLD.workspace AND i.enabled;
    ELSE
        UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
            WHERE (i.workspace,i.principal)=(OLD.workspace,OLD.principal) AND i.enabled;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_revoke_transferred_impersonation() FROM PUBLIC;
CREATE TRIGGER iam_revoke_impersonation_project AFTER UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization)
    EXECUTE FUNCTION iam_revoke_transferred_impersonation();
CREATE TRIGGER iam_revoke_impersonation_workspace AFTER UPDATE OF account,organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION iam_revoke_transferred_impersonation();
CREATE TRIGGER iam_revoke_impersonation_member AFTER UPDATE OF revoked_at ON workspace_memberships
    FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION iam_revoke_transferred_impersonation();
