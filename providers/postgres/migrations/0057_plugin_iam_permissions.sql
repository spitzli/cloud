-- An installed extension action remains in read_extensions. This table
-- records where the installation operator delegates grant authority to IAM.
CREATE TABLE project_extension_permissions (
    project bigint NOT NULL REFERENCES projects ON DELETE CASCADE,
    action text NOT NULL REFERENCES read_extensions,
    PRIMARY KEY (project,action)
);
CREATE INDEX project_extension_permissions_action ON project_extension_permissions (action,project);

ALTER TABLE iam_custom_roles ADD UNIQUE (id,project);
CREATE TABLE iam_role_extension_permissions (
    role text NOT NULL,
    project bigint NOT NULL,
    action text NOT NULL,
    position bigint NOT NULL CHECK (position>0),
    PRIMARY KEY (role,action),
    UNIQUE (role,position),
    FOREIGN KEY (role,project) REFERENCES iam_custom_roles (id,project) ON DELETE CASCADE,
    FOREIGN KEY (project,action) REFERENCES project_extension_permissions ON DELETE CASCADE
);
CREATE INDEX iam_role_extension_permissions_action ON iam_role_extension_permissions (action,role);

-- Disabling the project grant or transferring the project drops the
-- attached role permissions and advances the affected role revisions.
CREATE FUNCTION iam_revise_roles_on_extension_disable() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    UPDATE public.iam_custom_roles r SET revision=r.revision+1
    FROM public.iam_role_extension_permissions p
    WHERE p.role=r.id AND (p.project,p.action)=(OLD.project,OLD.action);
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION iam_revise_roles_on_extension_disable() FROM PUBLIC;
CREATE TRIGGER iam_revise_roles_on_extension_disable BEFORE DELETE ON project_extension_permissions
    FOR EACH ROW EXECUTE FUNCTION iam_revise_roles_on_extension_disable();

ALTER TABLE project_extension_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_role_extension_permissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON project_extension_permissions,iam_role_extension_permissions FROM PUBLIC,spitzli_api;

ALTER TABLE extension_audit DROP CONSTRAINT extension_audit_event_check;
ALTER TABLE extension_audit ADD CONSTRAINT extension_audit_event_check CHECK (event IN (
    'installed','provider_enabled','provider_disabled','granted','revoked',
    'provider_added','provider_removed','provider_draining',
    'revision_approved','revision_retired','revision_restored',
    'project_iam_enabled','project_iam_disabled'
));
-- Activation belongs to a project, not to an end-user principal.
ALTER TABLE extension_audit DROP CONSTRAINT extension_audit_check;
ALTER TABLE extension_audit ADD CONSTRAINT extension_audit_check CHECK (
    (project IS NOT NULL AND principal IS NOT NULL AND event IN ('granted','revoked'))
    OR (project IS NOT NULL AND principal IS NULL AND event IN ('project_iam_enabled','project_iam_disabled'))
    OR (project IS NULL AND principal IS NULL AND event NOT IN ('granted','revoked','project_iam_enabled','project_iam_disabled'))
);

CREATE FUNCTION iam_grantable_permissions(target_scope text,target_id bigint)
RETURNS TABLE (id text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT a.id FROM public.iam_permissions a WHERE a.kind='workspace'
    UNION ALL
    SELECT g.action FROM public.project_extension_permissions g
    WHERE $1='projects' AND g.project=$2
      AND EXISTS (SELECT 1 FROM public.extension_revisions r WHERE r.action=g.action AND r.approved);
$$;
REVOKE ALL ON FUNCTION iam_grantable_permissions(text,bigint) FROM PUBLIC;

CREATE FUNCTION iam_list_grantable_permissions(target_scope text,target_id bigint)
RETURNS TABLE (id text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT a.id FROM public.iam_grantable_permissions($1,$2) a
    LEFT JOIN public.iam_permissions built_in ON built_in.id=a.id
    WHERE public.iam_policy_admin($1,$2)
    ORDER BY built_in.position NULLS LAST,a.id;
$$;
REVOKE ALL ON FUNCTION iam_list_grantable_permissions(text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_list_grantable_permissions(text,bigint) TO spitzli_api;

CREATE OR REPLACE FUNCTION iam_project_extension_permissions(project_id bigint) RETURNS TABLE (id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT visible.action FROM (
        SELECT g.action FROM public.project_action_grants g WHERE g.project=$1
        UNION
        SELECT g.action FROM public.project_extension_permissions g WHERE g.project=$1
    ) visible WHERE public.iam_policy_admin('projects',$1);
$$;

-- Use the same live policy inputs as app IAM. Extension discovery calls this
-- in its read-only snapshot, bound to the exact action being discovered.
CREATE FUNCTION iam_extension_role_projects(requested_action text,caller bigint)
RETURNS TABLE (project bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT DISTINCT e.project FROM public.project_extension_permissions e
    JOIN public.iam_role_extension_permissions p ON (p.project,p.action)=(e.project,e.action)
    JOIN public.iam_custom_roles r ON r.id=p.role AND (r.scope,r.resource)=('projects',e.project) AND NOT r.disabled
    JOIN public.iam_bindings b ON (b.scope,b.resource,b.effect,b.role)=('projects',e.project,'allow',r.id)
    JOIN public.iam_policy_subjects($2) s ON s.id=b.principal
    WHERE e.action=$1 AND $2=NULLIF(current_setting('cloud.principal',true),'')::bigint
      AND (e.project::text=current_setting('cloud.project',true)
           OR (NULLIF(current_setting('cloud.project',true),'') IS NULL
               AND e.action=current_setting('cloud.extension_discovery_action',true)))
      AND (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
      AND public.iam_tag_matches(e.project,b.effect,b.tag_key,b.tag_value)
      AND NOT public.workspace_project_blocked(e.project);
$$;
REVOKE ALL ON FUNCTION iam_extension_role_projects(text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_extension_role_projects(text,bigint) TO spitzli_api;

-- A transfer removes project-level installation authority and its role grants.
CREATE FUNCTION iam_clear_transferred_extension_permissions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.project_extension_permissions g WHERE g.project=OLD.id;
    ELSE
        DELETE FROM public.project_extension_permissions g USING public.projects p
            WHERE g.project=p.id AND p.organization=OLD.workspace;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_clear_transferred_extension_permissions() FROM PUBLIC;
CREATE TRIGGER iam_clear_project_extension_permissions AFTER UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization)
    EXECUTE FUNCTION iam_clear_transferred_extension_permissions();
CREATE TRIGGER iam_clear_workspace_extension_permissions AFTER UPDATE OF account,organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION iam_clear_transferred_extension_permissions();

CREATE OR REPLACE FUNCTION iam_write_custom_role(
    target_scope text,target_id bigint,role_id text,ordering_id bigint,expected bigint,
    title text,permissions text[],disable boolean,correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current_revision bigint;
BEGIN
    IF public.iam_lock_custom_role_scope($1,$2,$9) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF $3 !~ '^custom\.[1-9][0-9]{0,18}$' OR $6 IS NULL OR char_length(btrim($6)) NOT BETWEEN 1 AND 100
        OR $7 IS NULL OR (NOT $8 AND cardinality($7)=0) OR ($8 AND cardinality($7)<>0)
        OR (SELECT count(*) FROM public.iam_grantable_permissions($1,$2) a WHERE a.id=ANY($7))<>cardinality($7)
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
    DELETE FROM public.iam_role_extension_permissions p WHERE p.role=$3;
    INSERT INTO public.iam_role_permissions(role,permission,position)
        SELECT $3,permission,ordinal FROM unnest($7) WITH ORDINALITY AS value(permission,ordinal)
        JOIN public.iam_permissions core ON core.id=permission;
    INSERT INTO public.iam_role_extension_permissions(role,project,action,position)
        SELECT $3,$2,permission,ordinal FROM unnest($7) WITH ORDINALITY AS value(permission,ordinal)
        JOIN public.project_extension_permissions e ON (e.project,e.action)=($2,permission)
        WHERE $1='projects';
    INSERT INTO public.iam_custom_role_audit(role,actor,revision,request_id,permissions,disabled)
        VALUES ($3,public.workspace_account_principal(),current_revision,$9,$7,$8);
    RETURN current_revision;
END;
$$;

CREATE OR REPLACE FUNCTION iam_custom_roles_for(target_scope text,target_id bigint,grantable boolean)
RETURNS TABLE (id text,title text,revision bigint,disabled boolean,permissions text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT r.id,r.title,d.revision,d.disabled,ARRAY(
        SELECT p.permission FROM (
            SELECT core.permission,core.position FROM public.iam_role_permissions core WHERE core.role=r.id
            UNION ALL
            SELECT extension.action,extension.position FROM public.iam_role_extension_permissions extension WHERE extension.role=r.id
        ) p ORDER BY p.position
    )
    FROM public.iam_roles r JOIN public.iam_custom_roles d USING (id)
    WHERE public.iam_policy_admin($1,$2) AND CASE WHEN $3
        THEN NOT d.disabled AND public.iam_custom_role_in_scope(d.scope,d.resource,$1,$2)
        ELSE (d.scope,d.resource)=($1,$2)
    END
    ORDER BY r.position;
$$;

CREATE OR REPLACE FUNCTION iam_set_extended_deny(
    target_scope text, target_id bigint, expected bigint, replacement jsonb, correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    allow_revision bigint;
    allow_bindings jsonb;
    policy_lock bigint;
    current_revision bigint;
    previous jsonb;
BEGIN
    SELECT p.revision,p.bindings INTO allow_revision,allow_bindings FROM public.iam_get_policy($1,$2,'allow') p;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- The no-op owner-only Allow write takes the resource and policy fence.
    policy_lock := public.iam_set_policy($1,$2,'allow',allow_revision,allow_bindings,$5);
    IF policy_lock IS NULL OR policy_lock<0 THEN RETURN policy_lock; END IF;

    SELECT p.revision INTO current_revision
        FROM public.iam_policies p WHERE (p.scope,p.resource,p.effect)=($1,$2,'deny');
    current_revision := COALESCE(current_revision,0);
    IF current_revision<>$3 THEN RETURN -1; END IF;
    IF jsonb_typeof($4)<>'array' OR jsonb_array_length($4)>64 OR EXISTS (
        SELECT 1 FROM jsonb_to_recordset($4) AS b(principal text,"grant" text,"expiresAt" bigint)
        WHERE b."expiresAt" IS NOT NULL
           OR NOT EXISTS (SELECT 1 FROM public.principals p WHERE p.id::text=b.principal)
           OR (NOT EXISTS (SELECT 1 FROM public.iam_permissions a WHERE a.id=b."grant") AND NOT (
               $1='projects' AND EXISTS (
                   SELECT 1 FROM public.iam_project_extension_permissions($2) g WHERE g.id=b."grant"
               )
           ))
    ) THEN RETURN -2; END IF;
    previous:=public.iam_policy_json($1,$2,'deny');
    IF previous=$4 THEN RETURN current_revision; END IF;

    current_revision:=current_revision+1;
    INSERT INTO public.iam_policies (scope,resource,effect,revision)
        VALUES ($1,$2,'deny',current_revision)
        ON CONFLICT (scope,resource,effect) DO UPDATE SET revision=EXCLUDED.revision;
    DELETE FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,'deny');
    INSERT INTO public.iam_bindings (scope,resource,effect,ordinal,principal,permission,extension_permission,tag_key,tag_value)
        SELECT $1,$2,'deny',ordinal,(entry->>'principal')::bigint,a.id,
            CASE WHEN a.id IS NULL THEN entry->>'grant' END,entry->'tag'->>'key',entry->'tag'->>'value'
        FROM jsonb_array_elements($4) WITH ORDINALITY AS b(entry,ordinal)
        LEFT JOIN public.iam_permissions a ON a.id=entry->>'grant';
    INSERT INTO public.iam_policy_audit (scope,resource,effect,actor,request_id,revision,previous,bindings)
        VALUES ($1,$2,'deny',public.workspace_account_principal(),$5,current_revision,previous,$4);
    RETURN current_revision;
END;
$$;
