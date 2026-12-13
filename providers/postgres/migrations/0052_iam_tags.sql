ALTER TABLE iam_bindings ADD COLUMN tag_key text, ADD COLUMN tag_value text,
    ADD CHECK ((tag_key IS NULL AND tag_value IS NULL) OR (
        tag_key ~ '^[a-z][a-z0-9_-]{0,31}$' AND tag_value ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'
        AND tag_key IS NOT NULL AND tag_value IS NOT NULL
    ));

CREATE TABLE iam_project_tags (
    project bigint NOT NULL REFERENCES projects ON DELETE CASCADE,
    key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_-]{0,31}$'),
    value text NOT NULL CHECK (value ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'),
    PRIMARY KEY (project,key)
);
CREATE TABLE iam_tag_revisions (
    project bigint PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision>0)
);
CREATE TABLE iam_tag_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project bigint NOT NULL,
    revision bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    previous jsonb NOT NULL,
    tags jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE iam_project_tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_tag_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE iam_tag_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON iam_project_tags,iam_tag_revisions,iam_tag_audit FROM PUBLIC,spitzli_api;

CREATE OR REPLACE FUNCTION iam_policy_json(target_scope text,target_id bigint,policy_effect text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'principal', b.principal::text,
        'grant', COALESCE(b.role,b.permission),
        'expiresAt', b.expires_at,
        'tag', CASE WHEN b.tag_key IS NOT NULL THEN jsonb_build_object('key',b.tag_key,'value',b.tag_value) END
    )) ORDER BY b.ordinal), '[]'::jsonb)
    FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,$3);
$$;

CREATE FUNCTION iam_set_tagged_policy(
    target_scope text, target_id bigint, policy_effect text,
    expected bigint, replacement jsonb, correlation text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    revision bigint;
BEGIN
    IF NOT public.iam_policy_admin($1,$2) THEN RETURN NULL; END IF;
    IF jsonb_typeof($5)<>'array' OR EXISTS (
        SELECT 1 FROM jsonb_array_elements($5) AS entries(entry)
        WHERE entry ? 'tag' AND (
            jsonb_typeof(entry->'tag') IS DISTINCT FROM 'object'
            OR COALESCE(entry->'tag'->>'key' !~ '^[a-z][a-z0-9_-]{0,31}$',true)
            OR COALESCE(entry->'tag'->>'value' !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',true)
            OR entry->'tag' IS DISTINCT FROM jsonb_build_object('key',entry->'tag'->>'key','value',entry->'tag'->>'value')
        )
    ) THEN RETURN -2; END IF;
    revision := public.iam_set_policy($1,$2,$3,$4,$5,$6);
    IF revision>$4 THEN
        UPDATE public.iam_bindings b SET tag_key=entry->'tag'->>'key',tag_value=entry->'tag'->>'value'
        FROM jsonb_array_elements($5) WITH ORDINALITY AS input(entry,ordinal)
        WHERE (b.scope,b.resource,b.effect,b.ordinal)=($1,$2,$3,input.ordinal) AND entry ? 'tag';
    END IF;
    RETURN revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_tagged_policy(text,bigint,text,bigint,jsonb,text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION iam_set_policy(text,bigint,text,bigint,jsonb,text) FROM spitzli_api;
GRANT EXECUTE ON FUNCTION iam_set_tagged_policy(text,bigint,text,bigint,jsonb,text) TO spitzli_api;

CREATE FUNCTION iam_tag_matches(project_id bigint,binding_effect text,tag_key text,tag_value text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT $3 IS NULL OR COALESCE((
        SELECT t.value=$4 FROM public.iam_project_tags t WHERE (t.project,t.key)=($1,$3)
    ),$2='deny');
$$;
REVOKE ALL ON FUNCTION iam_tag_matches(bigint,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION iam_effective_project(project_id bigint,caller bigint)
RETURNS TABLE (role text, denial text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT b.role,b.permission
    FROM public.iam_bindings b JOIN public.iam_project_ancestry($1,$2) a
      ON (b.scope,b.resource) IN (('projects',a.project),('workspaces',a.workspace),('organizations',a.organization))
    JOIN public.iam_policy_subjects($2) s ON s.id=b.principal
    WHERE (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
      AND public.iam_tag_matches($1,b.effect,b.tag_key,b.tag_value);
$$;

CREATE OR REPLACE FUNCTION iam_list_projects(after_id bigint)
RETURNS TABLE (id bigint,name text,icon text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH caller AS MATERIALIZED (SELECT public.workspace_account_principal() AS id),
    subjects AS MATERIALIZED (SELECT s.id FROM caller c CROSS JOIN LATERAL public.iam_policy_subjects(c.id) s),
    targets AS (
        SELECT b.scope,b.resource,b.tag_key,b.tag_value FROM public.iam_bindings b
        JOIN public.iam_role_permissions r ON r.role=b.role AND r.permission='apps.read'
        JOIN subjects s ON s.id=b.principal
        WHERE b.effect='allow' AND (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
    ), candidates AS (
        SELECT t.resource AS id FROM targets t WHERE t.scope='projects' AND t.resource>$1
            AND public.iam_tag_matches(t.resource,'allow',t.tag_key,t.tag_value)
        UNION
        SELECT p.id FROM targets t JOIN public.projects p ON p.organization=t.resource
        WHERE t.scope='workspaces' AND p.id>$1
            AND public.iam_tag_matches(p.id,'allow',t.tag_key,t.tag_value)
        UNION
        SELECT p.id FROM targets t JOIN public.cloud_organizations o ON o.id=t.resource AND o.archived_at IS NULL
        JOIN public.workspace_ownership w ON w.organization=o.id
        JOIN public.projects p ON p.organization=w.workspace
        WHERE t.scope='organizations' AND p.id>$1
            AND public.iam_tag_matches(p.id,'allow',t.tag_key,t.tag_value)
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
          AND public.iam_tag_matches(p.id,b.effect,b.tag_key,b.tag_value)
    )
    ORDER BY p.id LIMIT 51;
$$;

CREATE FUNCTION iam_get_project_tags(project_id bigint)
RETURNS TABLE (revision bigint,tags jsonb) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE((SELECT t.revision FROM public.iam_tag_revisions t WHERE t.project=$1),0),
           COALESCE((SELECT jsonb_object_agg(t.key,t.value) FROM public.iam_project_tags t WHERE t.project=$1),'{}'::jsonb)
    WHERE public.iam_policy_admin('projects',$1);
$$;
REVOKE ALL ON FUNCTION iam_get_project_tags(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_get_project_tags(bigint) TO spitzli_api;

CREATE FUNCTION iam_set_project_tags(project_id bigint,expected bigint,replacement jsonb,correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    allow_revision bigint;
    allow_bindings jsonb;
    policy_lock bigint;
    current_revision bigint;
    previous jsonb;
BEGIN
    SELECT p.revision,p.bindings INTO allow_revision,allow_bindings
       FROM public.iam_get_policy('projects',$1,'allow') p;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- The no-op policy write uses the same ancestor locks and owner check.
    policy_lock := public.iam_set_policy('projects',$1,'allow',allow_revision,allow_bindings,$4);
    IF policy_lock IS NULL OR policy_lock<0 THEN RETURN policy_lock; END IF;
    IF jsonb_typeof($3)<>'object' OR (SELECT count(*) FROM jsonb_each($3))>32 OR EXISTS (
        SELECT 1 FROM jsonb_each($3) AS tag(key,value)
        WHERE key !~ '^[a-z][a-z0-9_-]{0,31}$' OR jsonb_typeof(value)<>'string'
          OR (value #>> '{}') !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'
    ) THEN RETURN -2; END IF;
    SELECT t.revision,t.tags INTO current_revision,previous FROM public.iam_get_project_tags($1) t;
    IF current_revision<>$2 THEN RETURN -1; END IF;
    IF previous=$3 THEN RETURN current_revision; END IF;
    current_revision := current_revision+1;
    INSERT INTO public.iam_tag_revisions(project,revision) VALUES ($1,current_revision)
        ON CONFLICT (project) DO UPDATE SET revision=EXCLUDED.revision;
    DELETE FROM public.iam_project_tags t WHERE t.project=$1;
    INSERT INTO public.iam_project_tags(project,key,value) SELECT $1,key,value FROM jsonb_each_text($3);
    INSERT INTO public.iam_tag_audit(project,revision,actor,request_id,previous,tags)
        VALUES ($1,current_revision,public.workspace_account_principal(),$4,previous,$3);
    RETURN current_revision;
END;
$$;
REVOKE ALL ON FUNCTION iam_set_project_tags(bigint,bigint,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_set_project_tags(bigint,bigint,jsonb,text) TO spitzli_api;

CREATE FUNCTION iam_clear_transferred_tags() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.iam_project_tags t WHERE t.project=OLD.id;
        UPDATE public.iam_tag_revisions t SET revision=t.revision+1 WHERE t.project=OLD.id;
    ELSE
        DELETE FROM public.iam_project_tags t USING public.projects p
            WHERE t.project=p.id AND p.organization=OLD.workspace;
        UPDATE public.iam_tag_revisions t SET revision=t.revision+1 FROM public.projects p
            WHERE t.project=p.id AND p.organization=OLD.workspace;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION iam_clear_transferred_tags() FROM PUBLIC;
CREATE TRIGGER iam_clear_project_tags AFTER UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization)
    EXECUTE FUNCTION iam_clear_transferred_tags();
CREATE TRIGGER iam_clear_workspace_tags AFTER UPDATE OF account, organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION iam_clear_transferred_tags();
