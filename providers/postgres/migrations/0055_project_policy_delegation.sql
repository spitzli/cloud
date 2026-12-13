ALTER TABLE iam_bindings ADD COLUMN delegated_by bigint REFERENCES principals;
ALTER TABLE iam_bindings ADD CHECK (delegated_by IS NULL OR (scope='projects' AND effect='allow'));
CREATE UNIQUE INDEX iam_one_delegated_grant
    ON iam_bindings(resource,principal,role,delegated_by) WHERE delegated_by IS NOT NULL;

CREATE TABLE iam_project_delegates (
    project bigint NOT NULL REFERENCES projects ON DELETE CASCADE,
    workspace bigint NOT NULL REFERENCES organizations,
    principal bigint NOT NULL REFERENCES principals,
    expires_at bigint NOT NULL CHECK (expires_at BETWEEN 1 AND 253402300799),
    PRIMARY KEY (project,principal)
);
CREATE INDEX iam_project_delegates_workspace ON iam_project_delegates(workspace,principal);
CREATE TABLE iam_project_delegate_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    principal bigint NOT NULL REFERENCES principals,
    expires_at bigint,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE iam_project_delegates ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_project_delegate_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_project_delegates,iam_project_delegate_audit FROM PUBLIC,spitzli_api;

CREATE FUNCTION iam_set_project_delegate(project_id bigint,delegate_id bigint,expiry bigint,correlation text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    workspace_id bigint;
    prior jsonb;
    policy_revision bigint;
BEGIN
    SELECT p.organization INTO workspace_id FROM public.projects p WHERE p.id=$1;
    IF caller IS NULL OR workspace_id IS NULL OR NOT public.lock_owned_workspace(workspace_id) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.id,p.organization)=($1,workspace_id) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',$1));

    IF $3 IS NOT NULL THEN
        IF $2=caller OR $3<=extract(epoch FROM statement_timestamp()) OR $3>253402300799 THEN RETURN false; END IF;
        PERFORM 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=(workspace_id,$2) AND m.revoked_at IS NULL AND p.kind='user' FOR SHARE OF m;
        IF NOT FOUND THEN RETURN NULL; END IF;
        INSERT INTO public.iam_project_delegates(project,workspace,principal,expires_at)
            VALUES($1,workspace_id,$2,$3)
            ON CONFLICT(project,principal) DO UPDATE SET workspace=EXCLUDED.workspace,expires_at=EXCLUDED.expires_at;
    ELSE
        DELETE FROM public.iam_project_delegates d WHERE (d.project,d.principal)=($1,$2);
        IF NOT FOUND THEN RETURN true; END IF;
    END IF;
    prior:=public.iam_policy_json('projects',$1,'allow');
    DELETE FROM public.iam_bindings b
        WHERE b.scope='projects' AND b.resource=$1 AND b.delegated_by=$2 AND ($3 IS NULL OR b.expires_at>$3);
    IF FOUND THEN
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE (p.scope,p.resource,p.effect)=('projects',$1,'allow') RETURNING p.revision INTO policy_revision;
        INSERT INTO public.iam_policy_audit(scope,resource,effect,actor,request_id,revision,previous,bindings)
            VALUES('projects',$1,'allow',caller,$4,policy_revision,prior,public.iam_policy_json('projects',$1,'allow'));
    END IF;
    INSERT INTO public.iam_project_delegate_audit(project,actor,principal,expires_at,request_id)
        VALUES($1,caller,$2,$3,$4);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_project_delegate(bigint,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_set_project_delegate(bigint,bigint,bigint,text) TO spitzli_api;

CREATE FUNCTION iam_read_delegated_project_policy(project_id bigint)
RETURNS TABLE (revision bigint,bindings jsonb) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE(q.revision,0),COALESCE((
        SELECT jsonb_agg(jsonb_build_object('principal',b.principal::text,'grant',b.role,'expiresAt',b.expires_at) ORDER BY b.ordinal)
        FROM public.iam_bindings b WHERE b.scope='projects' AND b.resource=$1 AND b.effect='allow' AND b.delegated_by=d.principal
    ),'[]'::jsonb)
    FROM public.iam_project_delegates d JOIN public.projects p ON (p.id,p.organization)=(d.project,d.workspace)
    JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(d.workspace,d.principal)
    LEFT JOIN public.iam_policies q ON (q.scope,q.resource,q.effect)=('projects',p.id,'allow')
    WHERE d.project=$1 AND d.principal=public.workspace_account_principal() AND m.revoked_at IS NULL
      AND d.expires_at>extract(epoch FROM statement_timestamp());
$$;
REVOKE ALL ON FUNCTION iam_read_delegated_project_policy(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_read_delegated_project_policy(bigint) TO spitzli_api;

CREATE FUNCTION iam_write_delegated_project_binding(
    project_id bigint, recipient bigint, role_id text, expiry bigint,
    remove_binding boolean, expected bigint, correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    workspace_id bigint;
    delegate_expiry bigint;
    current_revision bigint;
    prior jsonb;
BEGIN
    IF caller IS NULL THEN RETURN NULL; END IF;
    SELECT d.workspace INTO workspace_id FROM public.iam_project_delegates d WHERE (d.project,d.principal)=($1,caller);
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=workspace_id FOR UPDATE;
    PERFORM 1 FROM public.projects p WHERE (p.id,p.organization)=($1,workspace_id) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',$1));
    SELECT d.expires_at INTO delegate_expiry FROM public.iam_project_delegates d
        JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(d.workspace,d.principal)
        WHERE (d.project,d.workspace,d.principal)=($1,workspace_id,caller)
          AND m.revoked_at IS NULL AND d.expires_at>extract(epoch FROM clock_timestamp());
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF $2=caller OR $3 NOT IN ('project.reader','project.deployer') THEN RETURN -2; END IF;
    SELECT COALESCE(p.revision,0) INTO current_revision
        FROM (SELECT 1) anchor LEFT JOIN public.iam_policies p
        ON (p.scope,p.resource,p.effect)=('projects',$1,'allow');
    IF current_revision<>$6 THEN RETURN -1; END IF;
    prior:=public.iam_policy_json('projects',$1,'allow');

    IF $5 THEN
        DELETE FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect,b.principal,b.role,b.delegated_by)
            =('projects',$1,'allow',$2,$3,caller);
        IF NOT FOUND THEN RETURN current_revision; END IF;
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE (p.scope,p.resource,p.effect)=('projects',$1,'allow') RETURNING p.revision INTO current_revision;
    ELSE
        IF $4 IS NULL OR $4<=extract(epoch FROM clock_timestamp()) OR $4>delegate_expiry THEN RETURN -2; END IF;
        PERFORM 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=(workspace_id,$2) AND m.revoked_at IS NULL AND p.kind='user' FOR SHARE OF m;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.iam_bindings b WHERE
            (b.scope,b.resource,b.effect,b.principal,b.role,b.delegated_by)=('projects',$1,'allow',$2,$3,caller))
            AND jsonb_array_length(prior)>=64 THEN RETURN -2; END IF;
        INSERT INTO public.iam_policies (scope,resource,effect,revision)
            VALUES ('projects',$1,'allow',1)
            ON CONFLICT (scope,resource,effect) DO UPDATE SET revision=iam_policies.revision+1
            RETURNING revision INTO current_revision;
        INSERT INTO public.iam_bindings (scope,resource,effect,ordinal,principal,role,expires_at,delegated_by)
        SELECT 'projects',$1,'allow',COALESCE(max(b.ordinal),0)+1,$2,$3,$4,caller
            FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=('projects',$1,'allow')
        ON CONFLICT (resource,principal,role,delegated_by) WHERE delegated_by IS NOT NULL
            DO UPDATE SET expires_at=EXCLUDED.expires_at;
    END IF;

    INSERT INTO public.iam_policy_audit(scope,resource,effect,actor,request_id,revision,previous,bindings)
        VALUES('projects',$1,'allow',caller,$7,current_revision,prior,public.iam_policy_json('projects',$1,'allow'));
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_write_delegated_project_binding(bigint,bigint,text,bigint,boolean,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_write_delegated_project_binding(bigint,bigint,text,bigint,boolean,bigint,text) TO spitzli_api;

-- A delegate must still belong to the owning workspace. Purge on revoke or
-- transfer so a later re-invite or transfer back cannot restore authority.
CREATE FUNCTION iam_clear_project_delegates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.iam_project_delegates d WHERE d.project=OLD.id;
    ELSIF TG_TABLE_NAME='workspace_ownership' THEN
        DELETE FROM public.iam_project_delegates d WHERE d.workspace=OLD.workspace;
    ELSE
        DELETE FROM public.iam_project_delegates d WHERE (d.workspace,d.principal)=(OLD.workspace,OLD.principal);
        WITH removed AS (
            DELETE FROM public.iam_bindings b USING public.projects p
            WHERE b.delegated_by=OLD.principal AND b.resource=p.id AND p.organization=OLD.workspace AND b.scope='projects'
            RETURNING b.resource
        )
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.scope='projects' AND q.effect='allow' AND q.resource IN (SELECT resource FROM removed);
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_clear_project_delegates() FROM PUBLIC;
CREATE TRIGGER iam_clear_project_delegates_transfer AFTER UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization) EXECUTE FUNCTION iam_clear_project_delegates();
CREATE TRIGGER iam_clear_workspace_delegates_transfer AFTER UPDATE OF account,organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION iam_clear_project_delegates();
CREATE TRIGGER iam_clear_member_delegation AFTER UPDATE OF revoked_at ON workspace_memberships
    FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION iam_clear_project_delegates();
