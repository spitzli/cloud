CREATE TABLE iam_policies (
    scope text NOT NULL CHECK (scope IN ('organizations','workspaces','projects')),
    resource bigint NOT NULL CHECK (resource>0),
    effect text NOT NULL CHECK (effect IN ('allow','deny')),
    revision bigint NOT NULL CHECK (revision>0),
    organization bigint GENERATED ALWAYS AS (CASE WHEN scope='organizations' THEN resource END) STORED
        REFERENCES cloud_organizations ON DELETE CASCADE,
    workspace bigint GENERATED ALWAYS AS (CASE WHEN scope='workspaces' THEN resource END) STORED
        REFERENCES organizations ON DELETE CASCADE,
    project bigint GENERATED ALWAYS AS (CASE WHEN scope='projects' THEN resource END) STORED
        REFERENCES projects ON DELETE CASCADE,
    PRIMARY KEY (scope,resource,effect)
);
CREATE INDEX iam_policies_organization ON iam_policies (organization) WHERE organization IS NOT NULL;
CREATE INDEX iam_policies_workspace ON iam_policies (workspace) WHERE workspace IS NOT NULL;
CREATE INDEX iam_policies_project ON iam_policies (project) WHERE project IS NOT NULL;

CREATE TABLE iam_bindings (
    scope text NOT NULL,
    resource bigint NOT NULL,
    effect text NOT NULL,
    ordinal bigint NOT NULL,
    principal bigint NOT NULL REFERENCES principals,
    role text REFERENCES iam_roles,
    permission text REFERENCES iam_permissions,
    expires_at bigint,
    PRIMARY KEY (scope,resource,effect,ordinal),
    FOREIGN KEY (scope,resource,effect) REFERENCES iam_policies ON DELETE CASCADE,
    CHECK (
        (effect='allow' AND role IS NOT NULL AND permission IS NULL AND (expires_at IS NULL OR expires_at BETWEEN 1 AND 253402300799))
        OR (effect='deny' AND permission IS NOT NULL AND role IS NULL AND expires_at IS NULL)
    )
);
CREATE INDEX iam_bindings_principal ON iam_bindings (principal,scope,resource,effect);

CREATE TABLE iam_policy_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope text NOT NULL,
    resource bigint NOT NULL,
    effect text NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    revision bigint NOT NULL,
    previous jsonb NOT NULL,
    bindings jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX iam_policy_audit_resource ON iam_policy_audit (scope,resource,id);

ALTER TABLE iam_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_policy_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_policies, iam_bindings, iam_policy_audit FROM PUBLIC, spitzli_api;

CREATE FUNCTION iam_policy_admin(target_scope text, target_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE $1
        WHEN 'organizations' THEN EXISTS (
            SELECT 1 FROM public.cloud_organizations o
            JOIN public.organization_memberships m ON m.organization=o.id
            WHERE o.id=$2 AND o.archived_at IS NULL AND m.role='owner'
              AND m.principal=public.workspace_account_principal()
        )
        WHEN 'workspaces' THEN public.workspace_is_owner($2)
        WHEN 'projects' THEN EXISTS (
            SELECT 1 FROM public.projects p
            WHERE p.id=$2 AND public.workspace_is_owner(p.organization)
        )
        ELSE false
    END;
$$;
REVOKE ALL ON FUNCTION iam_policy_admin(text,bigint) FROM PUBLIC;

CREATE FUNCTION iam_policy_json(target_scope text,target_id bigint,policy_effect text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'principal', b.principal::text,
        'grant', COALESCE(b.role,b.permission),
        'expiresAt', b.expires_at
    )) ORDER BY b.ordinal), '[]'::jsonb)
    FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,$3);
$$;
REVOKE ALL ON FUNCTION iam_policy_json(text,bigint,text) FROM PUBLIC;

CREATE FUNCTION iam_get_policy(target_scope text,target_id bigint,policy_effect text)
RETURNS TABLE (revision bigint, bindings jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE(p.revision,0), public.iam_policy_json($1,$2,$3)
    FROM (SELECT 1) anchor LEFT JOIN public.iam_policies p
        ON (p.scope,p.resource,p.effect)=($1,$2,$3)
    WHERE $3 IN ('allow','deny') AND public.iam_policy_admin($1,$2);
$$;
REVOKE ALL ON FUNCTION iam_get_policy(text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_get_policy(text,bigint,text) TO spitzli_api;

-- Policy fences have their own lock namespace. Project requests already hold
-- a project row lock, so they cannot take parent resource row locks here.
CREATE FUNCTION iam_policy_lock_key(target_scope text,target_id bigint) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
    SELECT hashtextextended('spitzli.iam/' || $1 || '/' || $2::text,0);
$$;
REVOKE ALL ON FUNCTION iam_policy_lock_key(text,bigint) FROM PUBLIC;

CREATE FUNCTION iam_set_policy(
    target_scope text, target_id bigint, policy_effect text,
    expected bigint, replacement jsonb, correlation text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    parent_workspace bigint;
    parent_organization bigint;
    current_organization bigint;
    current_revision bigint;
    previous jsonb;
BEGIN
    IF $3 NOT IN ('allow','deny') OR NOT public.iam_policy_admin($1,$2) THEN RETURN NULL; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'IAM policy writes require read committed isolation';
    END IF;

    IF $1='organizations' THEN
        PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$2 FOR UPDATE;
    ELSE
        IF $1='projects' THEN
            SELECT p.organization INTO parent_workspace FROM public.projects p WHERE p.id=$2;
        ELSE
            parent_workspace := $2;
        END IF;
        SELECT o.organization INTO parent_organization
          FROM public.workspace_ownership o WHERE o.workspace=parent_workspace;
        IF parent_organization IS NOT NULL THEN
            PERFORM 1 FROM public.cloud_organizations o WHERE o.id=parent_organization FOR UPDATE;
        END IF;
        PERFORM 1 FROM public.organizations w WHERE w.id=parent_workspace FOR UPDATE;
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT o.organization INTO current_organization
          FROM public.workspace_ownership o WHERE o.workspace=parent_workspace;
        IF current_organization IS DISTINCT FROM parent_organization THEN RETURN NULL; END IF;
        IF $1='projects' THEN
            PERFORM 1 FROM public.projects p WHERE p.id=$2 AND p.organization=parent_workspace FOR UPDATE;
            IF NOT FOUND THEN RETURN NULL; END IF;
        END IF;
    END IF;
    IF NOT public.iam_policy_admin($1,$2) THEN RETURN NULL; END IF;

    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key($1,$2));
    SELECT p.revision INTO current_revision
      FROM public.iam_policies p WHERE (p.scope,p.resource,p.effect)=($1,$2,$3) FOR UPDATE;
    current_revision := COALESCE(current_revision,0);
    IF current_revision<>$4 THEN RETURN -1; END IF;

    IF jsonb_typeof($5)<>'array' OR jsonb_array_length($5)>64 OR EXISTS (
        SELECT 1 FROM jsonb_to_recordset($5) AS b(principal text,"grant" text,"expiresAt" bigint)
        WHERE b.principal IS NULL OR b.principal !~ '^[1-9][0-9]{0,18}$'
          OR length(b.principal)=19 AND b.principal>'9223372036854775807'
          OR NOT EXISTS (SELECT 1 FROM public.principals p WHERE p.id::text=b.principal)
          OR ($3='allow' AND (
                b."grant" IS NULL OR b."expiresAt" NOT BETWEEN 1 AND 253402300799 OR
                NOT EXISTS (SELECT 1 FROM public.iam_roles r
                    WHERE r.id=b."grant" AND r.id<>'owner'
                      AND (r.scope='workspace' OR ($1='projects' AND r.scope='project')))
            ))
          OR ($3='deny' AND (
                b."expiresAt" IS NOT NULL OR NOT EXISTS (
                    SELECT 1 FROM public.iam_permissions a WHERE a.id=b."grant" AND a.kind='workspace'
                )
            ))
    ) THEN RETURN -2; END IF;

    previous := public.iam_policy_json($1,$2,$3);
    IF previous=$5 THEN RETURN current_revision; END IF;
    current_revision := current_revision+1;
    INSERT INTO public.iam_policies (scope,resource,effect,revision)
        VALUES ($1,$2,$3,current_revision)
        ON CONFLICT (scope,resource,effect) DO UPDATE SET revision=EXCLUDED.revision;
    DELETE FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,$3);
    INSERT INTO public.iam_bindings (scope,resource,effect,ordinal,principal,role,permission,expires_at)
        SELECT $1,$2,$3,ordinal,(entry->>'principal')::bigint,
            CASE WHEN $3='allow' THEN entry->>'grant' END,
            CASE WHEN $3='deny' THEN entry->>'grant' END,
            (entry->>'expiresAt')::bigint
        FROM jsonb_array_elements($5) WITH ORDINALITY AS b(entry,ordinal);
    INSERT INTO public.iam_policy_audit (scope,resource,effect,actor,request_id,revision,previous,bindings)
        VALUES ($1,$2,$3,public.workspace_account_principal(),$6,current_revision,previous,$5);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_policy(text,bigint,text,bigint,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_set_policy(text,bigint,text,bigint,jsonb,text) TO spitzli_api;

CREATE FUNCTION iam_project_ancestry(project_id bigint,caller bigint)
RETURNS TABLE (project bigint,workspace bigint,organization bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT p.id, p.organization, active_org.id
    FROM public.projects p LEFT JOIN public.workspace_ownership o ON o.workspace=p.organization
    LEFT JOIN public.cloud_organizations active_org ON active_org.id=o.organization AND active_org.archived_at IS NULL
    WHERE p.id=$1 AND p.id::text=current_setting('cloud.project',true)
      AND $2=NULLIF(current_setting('cloud.principal',true),'')::bigint;
$$;
REVOKE ALL ON FUNCTION iam_project_ancestry(bigint,bigint) FROM PUBLIC;

-- Lock even when no policy row exists yet. The follow-up statement reads
-- the committed policy revision after any concurrent writer releases its lock.
CREATE FUNCTION iam_lock_project_policies(project_id bigint,caller bigint) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    parent_workspace bigint;
    parent_organization bigint;
BEGIN
    SELECT a.workspace,a.organization INTO parent_workspace,parent_organization
      FROM public.iam_project_ancestry($1,$2) a;
    IF NOT FOUND THEN RETURN false; END IF;
    IF parent_organization IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock_shared(public.iam_policy_lock_key('organizations',parent_organization));
    END IF;
    PERFORM pg_advisory_xact_lock_shared(public.iam_policy_lock_key('workspaces',parent_workspace));
    PERFORM pg_advisory_xact_lock_shared(public.iam_policy_lock_key('projects',$1));
    IF NOT EXISTS (SELECT 1 FROM public.iam_project_ancestry($1,$2) a
        WHERE (a.workspace,a.organization) IS NOT DISTINCT FROM (parent_workspace,parent_organization)) THEN
        RETURN false;
    END IF;
    PERFORM q.revision FROM public.iam_policies q
        WHERE (q.scope,q.resource) IN (('projects',$1),('workspaces',parent_workspace),('organizations',parent_organization))
        ORDER BY q.scope,q.resource,q.effect FOR SHARE OF q;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION iam_lock_project_policies(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_lock_project_policies(bigint,bigint) TO spitzli_api;

CREATE FUNCTION iam_effective_project(project_id bigint,caller bigint)
RETURNS TABLE (role text, denial text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT b.role,b.permission
    FROM public.iam_bindings b JOIN public.iam_project_ancestry($1,$2) a
      ON (b.scope,b.resource) IN (('projects',a.project),('workspaces',a.workspace),('organizations',a.organization))
    WHERE b.principal=$2 AND (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()));
$$;
REVOKE ALL ON FUNCTION iam_effective_project(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_effective_project(bigint,bigint) TO spitzli_api;

-- A move invalidates direct policies issued under the source ownership.
-- Revisions remain monotonic and the transfer itself is audited by Core.
CREATE FUNCTION iam_clear_transferred_bindings() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',OLD.id));
        DELETE FROM public.iam_bindings b WHERE b.scope='projects' AND b.resource=OLD.id;
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE p.scope='projects' AND p.resource=OLD.id;
    ELSE
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('workspaces',OLD.workspace));
        DELETE FROM public.iam_bindings b
            WHERE (b.scope='workspaces' AND b.resource=OLD.workspace)
               OR (b.scope='projects' AND EXISTS (
                   SELECT 1 FROM public.projects p WHERE p.id=b.resource AND p.organization=OLD.workspace
               ));
        UPDATE public.iam_policies q SET revision=q.revision+1
            WHERE q.workspace=OLD.workspace OR EXISTS (
                SELECT 1 FROM public.projects p WHERE p.id=q.project AND p.organization=OLD.workspace
            );
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_clear_transferred_bindings() FROM PUBLIC;
CREATE TRIGGER iam_clear_project_transfer BEFORE UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization)
    EXECUTE FUNCTION iam_clear_transferred_bindings();
CREATE TRIGGER iam_clear_workspace_transfer BEFORE UPDATE OF account, organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION iam_clear_transferred_bindings();

-- Existing account offboarding and policy edits share the ancestor lock order.
-- Remove explicit grants in the revoked scope and keep protective Deny rules.
CREATE FUNCTION iam_revoke_removed_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='organization_memberships' THEN
        WITH scope_set AS (
            SELECT 'organizations' AS scope,OLD.organization AS resource
            UNION ALL
            SELECT 'workspaces',w.workspace FROM public.workspace_ownership w WHERE w.organization=OLD.organization
            UNION ALL
            SELECT 'projects',p.id FROM public.projects p
            JOIN public.workspace_ownership w ON w.workspace=p.organization
            WHERE w.organization=OLD.organization
        ), removed AS (
            DELETE FROM public.iam_bindings b USING scope_set s
            WHERE (b.scope,b.resource)=(s.scope,s.resource) AND b.effect='allow' AND b.principal=OLD.principal
            RETURNING b.scope,b.resource
        )
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r);
        RETURN OLD;
    END IF;

    WITH scope_set AS (
        SELECT 'workspaces' AS scope,OLD.workspace AS resource
        UNION ALL
        SELECT 'projects',p.id FROM public.projects p WHERE p.organization=OLD.workspace
    ), removed AS (
        DELETE FROM public.iam_bindings b USING scope_set s
        WHERE (b.scope,b.resource)=(s.scope,s.resource) AND b.effect='allow' AND b.principal=OLD.principal
        RETURNING b.scope,b.resource
    )
    UPDATE public.iam_policies q SET revision=q.revision+1
    WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_revoke_removed_member() FROM PUBLIC;
CREATE TRIGGER iam_revoke_org_member AFTER DELETE ON organization_memberships
    FOR EACH ROW EXECUTE FUNCTION iam_revoke_removed_member();
CREATE TRIGGER iam_revoke_workspace_member AFTER UPDATE OF revoked_at ON workspace_memberships
    FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION iam_revoke_removed_member();
