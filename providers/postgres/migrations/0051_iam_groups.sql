ALTER TABLE principals DROP CONSTRAINT principals_kind_check;
ALTER TABLE principals ADD CHECK (kind IN ('user','service','group'));

CREATE TABLE iam_groups (
    id bigint PRIMARY KEY REFERENCES principals,
    organization bigint NOT NULL REFERENCES cloud_organizations,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE UNIQUE INDEX iam_group_names ON iam_groups (organization,lower(name));
CREATE INDEX iam_groups_organization ON iam_groups (organization,id);
CREATE TABLE iam_group_members (
    group_id bigint NOT NULL REFERENCES iam_groups ON DELETE CASCADE,
    principal bigint NOT NULL REFERENCES principals,
    PRIMARY KEY (group_id,principal)
);
CREATE INDEX iam_group_subjects ON iam_group_members (principal,group_id);

CREATE TABLE iam_group_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES iam_groups,
    actor bigint NOT NULL REFERENCES principals,
    revision bigint NOT NULL,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    members bigint[] NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE iam_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_group_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_groups,iam_group_members,iam_group_audit FROM PUBLIC,spitzli_api;

CREATE FUNCTION iam_create_group(org_id bigint,new_id bigint,display_name text,correlation text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.iam_groups g WHERE g.organization=$1 AND lower(g.name)=lower(btrim($3))) THEN
        RETURN false;
    END IF;
    INSERT INTO public.principals(id,kind) VALUES ($2,'group');
    INSERT INTO public.iam_groups(id,organization,name) VALUES ($2,$1,btrim($3));
    INSERT INTO public.iam_group_audit(group_id,actor,revision,request_id,members)
        VALUES ($2,public.workspace_account_principal(),1,$4,'{}');
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION iam_create_group(bigint,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_create_group(bigint,bigint,text,text) TO spitzli_api;

CREATE FUNCTION iam_list_groups(org_id bigint, after_id bigint)
RETURNS TABLE (id bigint,name text,revision bigint,members bigint[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT g.id,g.name,g.revision,ARRAY(
        SELECT m.principal FROM public.iam_group_members m WHERE m.group_id=g.id ORDER BY m.principal
    )
    FROM public.iam_groups g WHERE public.iam_policy_admin('organizations',$1)
      AND g.organization=$1 AND g.id>$2 ORDER BY g.id LIMIT 51;
$$;
REVOKE ALL ON FUNCTION iam_list_groups(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_list_groups(bigint,bigint) TO spitzli_api;

CREATE FUNCTION iam_set_group_members(org_id bigint,target_id bigint,expected bigint,replacement bigint[],correlation text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current_revision bigint;
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('organizations',$1));
    SELECT g.revision INTO current_revision
      FROM public.iam_groups g WHERE g.organization=$1 AND g.id=$2 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF current_revision<>$3 THEN RETURN -1; END IF;
    IF $4 IS NULL OR cardinality($4)>64 OR cardinality($4)<>(
        SELECT count(*) FROM public.organization_memberships m
        JOIN public.principals p ON p.id=m.principal AND p.kind='user'
        WHERE m.organization=$1 AND m.principal=ANY($4)
    ) THEN RETURN -2; END IF;
    IF ARRAY(SELECT m.principal FROM public.iam_group_members m WHERE m.group_id=$2 ORDER BY m.principal)
        = ARRAY(SELECT id FROM unnest($4) AS member(id) ORDER BY id) THEN RETURN current_revision; END IF;

    DELETE FROM public.iam_group_members m WHERE m.group_id=$2;
    INSERT INTO public.iam_group_members(group_id,principal) SELECT $2,id FROM unnest($4) AS member(id);
    UPDATE public.iam_groups g SET revision=g.revision+1 WHERE g.id=$2 RETURNING g.revision INTO current_revision;
    INSERT INTO public.iam_group_audit(group_id,actor,revision,request_id,members)
        VALUES ($2,public.workspace_account_principal(),current_revision,$5,$4);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_group_members(bigint,bigint,bigint,bigint[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_set_group_members(bigint,bigint,bigint,bigint[],text) TO spitzli_api;

CREATE FUNCTION iam_verify_group_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    group_org bigint;
    resource_org bigint;
BEGIN
    SELECT g.organization INTO group_org FROM public.iam_groups g WHERE g.id=NEW.principal;
    IF NOT FOUND THEN RETURN NEW; END IF;
    IF NEW.scope='organizations' THEN
        resource_org := NEW.resource;
    ELSIF NEW.scope='workspaces' THEN
        SELECT w.organization INTO resource_org FROM public.workspace_ownership w WHERE w.workspace=NEW.resource;
    ELSE
        SELECT w.organization INTO resource_org FROM public.projects p
        JOIN public.workspace_ownership w ON w.workspace=p.organization WHERE p.id=NEW.resource;
    END IF;
    IF resource_org IS DISTINCT FROM group_org THEN
        RAISE EXCEPTION 'IAM group is outside the resource organization'
            USING ERRCODE='check_violation', CONSTRAINT='iam_binding_group_scope';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_verify_group_binding() FROM PUBLIC;
CREATE TRIGGER iam_verify_group_binding BEFORE INSERT OR UPDATE OF scope,resource,principal ON iam_bindings
    FOR EACH ROW EXECUTE FUNCTION iam_verify_group_binding();

CREATE FUNCTION iam_policy_subjects(caller bigint) RETURNS TABLE (id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT $1 WHERE $1 IS NOT NULL
    UNION ALL
    SELECT g.id FROM public.iam_group_members m JOIN public.iam_groups g ON g.id=m.group_id
    JOIN public.organization_memberships o ON o.organization=g.organization AND o.principal=m.principal
    WHERE m.principal=$1;
$$;
REVOKE ALL ON FUNCTION iam_policy_subjects(bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION iam_effective_project(project_id bigint,caller bigint)
RETURNS TABLE (role text, denial text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT b.role,b.permission
    FROM public.iam_bindings b JOIN public.iam_project_ancestry($1,$2) a
      ON (b.scope,b.resource) IN (('projects',a.project),('workspaces',a.workspace),('organizations',a.organization))
    JOIN public.iam_policy_subjects($2) s ON s.id=b.principal
    WHERE b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp());
$$;

CREATE OR REPLACE FUNCTION iam_list_projects(after_id bigint)
RETURNS TABLE (id bigint,name text,icon text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH caller AS MATERIALIZED (SELECT public.workspace_account_principal() AS id),
    subjects AS MATERIALIZED (SELECT s.id FROM caller c CROSS JOIN LATERAL public.iam_policy_subjects(c.id) s),
    targets AS (
        SELECT b.scope,b.resource FROM public.iam_bindings b
        JOIN public.iam_role_permissions r ON r.role=b.role AND r.permission='apps.read'
        JOIN subjects s ON s.id=b.principal
        WHERE b.effect='allow' AND (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
    ), candidates AS (
        SELECT t.resource AS id FROM targets t WHERE t.scope='projects' AND t.resource>$1
        UNION
        SELECT p.id FROM targets t JOIN public.projects p ON p.organization=t.resource
        WHERE t.scope='workspaces' AND p.id>$1
        UNION
        SELECT p.id FROM targets t JOIN public.cloud_organizations o ON o.id=t.resource AND o.archived_at IS NULL
        JOIN public.workspace_ownership w ON w.organization=o.id
        JOIN public.projects p ON p.organization=w.workspace
        WHERE t.scope='organizations' AND p.id>$1
    )
    SELECT p.id,p.name,p.icon FROM candidates found JOIN public.projects p USING (id)
    LEFT JOIN public.workspace_ownership w ON w.workspace=p.organization
    LEFT JOIN public.cloud_organizations active_org ON active_org.id=w.organization AND active_org.archived_at IS NULL
    CROSS JOIN caller c
    WHERE NOT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=p.organization AND m.principal=c.id AND m.revoked_at IS NOT NULL
    ) AND NOT EXISTS (
        SELECT 1 FROM public.iam_bindings b JOIN subjects s ON s.id=b.principal
        WHERE b.effect='deny' AND b.permission='apps.read'
          AND (b.scope,b.resource) IN (('projects',p.id),('workspaces',p.organization),('organizations',active_org.id))
    )
    ORDER BY p.id LIMIT 51;
$$;

CREATE FUNCTION iam_fence_group_offboarding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('organizations',OLD.organization));
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION iam_fence_group_offboarding() FROM PUBLIC;
CREATE TRIGGER iam_fence_group_offboarding BEFORE DELETE ON organization_memberships
    FOR EACH ROW EXECUTE FUNCTION iam_fence_group_offboarding();

CREATE FUNCTION iam_remove_offboarded_group_members() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    -- Policy rows are locked by the preceding iam_revoke_org_member trigger.
    PERFORM g.id FROM public.iam_groups g
    JOIN public.iam_group_members m ON m.group_id=g.id
    WHERE g.organization=OLD.organization AND m.principal=OLD.principal
    ORDER BY g.id FOR UPDATE OF g;
    WITH removed AS (
        DELETE FROM public.iam_group_members m USING public.iam_groups g
        WHERE m.group_id=g.id AND m.principal=OLD.principal AND g.organization=OLD.organization
        RETURNING m.group_id
    )
    UPDATE public.iam_groups g SET revision=g.revision+1
        WHERE g.id IN (SELECT r.group_id FROM removed r);
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION iam_remove_offboarded_group_members() FROM PUBLIC;
CREATE TRIGGER iam_zz_revoke_groups AFTER DELETE ON organization_memberships
    FOR EACH ROW EXECUTE FUNCTION iam_remove_offboarded_group_members();
