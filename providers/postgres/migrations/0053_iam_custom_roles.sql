ALTER TABLE iam_roles ADD COLUMN release_owned boolean NOT NULL DEFAULT true;
ALTER TABLE iam_roles ADD CHECK (release_owned = (id NOT LIKE 'custom.%'));

CREATE TABLE iam_custom_roles (
    id text PRIMARY KEY REFERENCES iam_roles,
    scope text NOT NULL CHECK (scope IN ('organizations','workspaces','projects')),
    resource bigint NOT NULL CHECK (resource>0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
    disabled boolean NOT NULL DEFAULT false,
    organization bigint GENERATED ALWAYS AS (CASE WHEN scope='organizations' THEN resource END) STORED
        REFERENCES cloud_organizations,
    workspace bigint GENERATED ALWAYS AS (CASE WHEN scope='workspaces' THEN resource END) STORED
        REFERENCES organizations,
    project bigint GENERATED ALWAYS AS (CASE WHEN scope='projects' THEN resource END) STORED
        REFERENCES projects
);
CREATE INDEX iam_custom_roles_target ON iam_custom_roles (scope,resource,id);
CREATE TABLE iam_custom_role_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    role text NOT NULL REFERENCES iam_custom_roles,
    actor bigint NOT NULL REFERENCES principals,
    revision bigint NOT NULL,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    permissions text[] NOT NULL,
    disabled boolean NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE iam_custom_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_custom_role_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_role_permissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_custom_roles,iam_custom_role_audit FROM PUBLIC,spitzli_api;

CREATE POLICY api_release_roles ON iam_roles FOR SELECT TO spitzli_api USING (release_owned);
CREATE POLICY api_release_role_permissions ON iam_role_permissions FOR SELECT TO spitzli_api USING (
    EXISTS (SELECT 1 FROM iam_roles r WHERE r.id=iam_role_permissions.role AND r.release_owned)
);

CREATE FUNCTION iam_custom_role_in_scope(role_scope text,role_resource bigint,target_scope text,target_resource bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT ($1,$2)=($3,$4)
       OR ($1='organizations' AND $3='workspaces' AND EXISTS (
           SELECT 1 FROM public.workspace_ownership w WHERE w.workspace=$4 AND w.organization=$2
       )) OR ($3='projects' AND EXISTS (
           SELECT 1 FROM public.projects p LEFT JOIN public.workspace_ownership w ON w.workspace=p.organization
           WHERE p.id=$4 AND (('workspaces',p.organization)=($1,$2) OR ('organizations',w.organization)=($1,$2))
       ));
$$;
REVOKE ALL ON FUNCTION iam_custom_role_in_scope(text,bigint,text,bigint) FROM PUBLIC;

CREATE FUNCTION iam_verify_custom_role_binding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NEW.role LIKE 'custom.%' AND NOT EXISTS (
        SELECT 1 FROM public.iam_custom_roles r WHERE r.id=NEW.role AND NOT r.disabled
          AND public.iam_custom_role_in_scope(r.scope,r.resource,NEW.scope,NEW.resource)
    ) THEN
        RAISE EXCEPTION 'Custom role is disabled or outside the resource scope'
            USING ERRCODE='check_violation', CONSTRAINT='iam_binding_custom_role_scope';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_verify_custom_role_binding() FROM PUBLIC;
CREATE TRIGGER iam_verify_custom_role_binding BEFORE INSERT OR UPDATE OF scope,resource,role ON iam_bindings
    FOR EACH ROW EXECUTE FUNCTION iam_verify_custom_role_binding();

-- Reuse the factored policy fence without replacing the Allow bindings.
CREATE FUNCTION iam_lock_custom_role_scope(target_scope text,target_id bigint,correlation text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    revision bigint;
    bindings jsonb;
BEGIN
    SELECT p.revision,p.bindings INTO revision,bindings FROM public.iam_get_policy($1,$2,'allow') p;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN public.iam_set_policy($1,$2,'allow',revision,bindings,$3)=revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_lock_custom_role_scope(text,bigint,text) FROM PUBLIC;

CREATE FUNCTION iam_write_custom_role(
    target_scope text,target_id bigint,role_id text,ordering_id bigint,expected bigint,
    title text,permissions text[],disable boolean,correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current_revision bigint;
BEGIN
    IF public.iam_lock_custom_role_scope($1,$2,$9) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF $3 !~ '^custom\.[1-9][0-9]{0,18}$' OR $6 IS NULL OR char_length(btrim($6)) NOT BETWEEN 1 AND 100
        OR $7 IS NULL OR (NOT $8 AND cardinality($7)=0) OR ($8 AND cardinality($7)<>0)
        OR (SELECT count(*) FROM public.iam_permissions a WHERE a.kind='workspace' AND a.id=ANY($7))<>cardinality($7)
        THEN RETURN -2; END IF;
    SELECT r.revision INTO current_revision
      FROM public.iam_custom_roles r WHERE (r.id,r.scope,r.resource)=($3,$1,$2) FOR UPDATE;
    IF $5=0 AND NOT FOUND AND $4>0 AND NOT $8 THEN
        IF (SELECT count(*) FROM public.iam_custom_roles r WHERE (r.scope,r.resource)=($1,$2))>=64 THEN
            RETURN -2;
        END IF;
        INSERT INTO public.iam_roles(id,title,scope,position,release_owned) VALUES ($3,btrim($6),'workspace',$4,false);
        INSERT INTO public.iam_custom_roles(id,scope,resource) VALUES ($3,$1,$2);
        current_revision := 1;
    ELSE
        IF current_revision IS NULL THEN RETURN NULL; END IF;
        IF current_revision<>$5 THEN RETURN -1; END IF;
        UPDATE public.iam_custom_roles r SET revision=r.revision+1,disabled=$8
            WHERE r.id=$3 RETURNING r.revision INTO current_revision;
        UPDATE public.iam_roles r SET title=btrim($6) WHERE r.id=$3 AND NOT r.release_owned;
    END IF;
    DELETE FROM public.iam_role_permissions p WHERE p.role=$3;
    INSERT INTO public.iam_role_permissions(role,permission,position)
        SELECT $3,permission,ordinal FROM unnest($7) WITH ORDINALITY AS value(permission,ordinal);
    INSERT INTO public.iam_custom_role_audit(role,actor,revision,request_id,permissions,disabled)
        VALUES ($3,public.workspace_account_principal(),current_revision,$9,$7,$8);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_write_custom_role(text,bigint,text,bigint,bigint,text,text[],boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_write_custom_role(text,bigint,text,bigint,bigint,text,text[],boolean,text) TO spitzli_api;

CREATE FUNCTION iam_custom_roles_for(target_scope text,target_id bigint,grantable boolean)
RETURNS TABLE (id text,title text,revision bigint,disabled boolean,permissions text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT r.id,r.title,d.revision,d.disabled,ARRAY(
        SELECT p.permission FROM public.iam_role_permissions p WHERE p.role=r.id ORDER BY p.position
    )
    FROM public.iam_roles r JOIN public.iam_custom_roles d USING (id)
    WHERE public.iam_policy_admin($1,$2) AND CASE WHEN $3
        THEN NOT d.disabled AND public.iam_custom_role_in_scope(d.scope,d.resource,$1,$2)
        ELSE (d.scope,d.resource)=($1,$2)
    END
    ORDER BY r.position;
$$;
REVOKE ALL ON FUNCTION iam_custom_roles_for(text,bigint,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_custom_roles_for(text,bigint,boolean) TO spitzli_api;

-- Resolve custom permissions only on this bound principal's effective grants.
-- Runtime callers cannot inspect custom permission sets by arbitrary role ID.
CREATE FUNCTION iam_resolve_project_action(project_id bigint,caller bigint,permission_id text)
RETURNS TABLE (role text,denial text,custom_granted boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT e.role,e.denial,EXISTS (
        SELECT 1 FROM public.iam_custom_roles r JOIN public.iam_role_permissions p ON p.role=r.id
        WHERE r.id=e.role AND NOT r.disabled AND p.permission=$3
    )
    FROM public.iam_effective_project($1,$2) e;
$$;
REVOKE ALL ON FUNCTION iam_resolve_project_action(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_resolve_project_action(bigint,bigint,text) TO spitzli_api;
