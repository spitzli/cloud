ALTER TABLE iam_bindings
    ADD COLUMN extension_permission text REFERENCES read_extensions (action);
ALTER TABLE iam_bindings DROP CONSTRAINT iam_bindings_check;
ALTER TABLE iam_bindings ADD CHECK (
    (effect='allow' AND role IS NOT NULL AND permission IS NULL AND extension_permission IS NULL
      AND (expires_at IS NULL OR expires_at BETWEEN 1 AND 253402300799))
    OR (effect='deny' AND role IS NULL AND expires_at IS NULL AND
       ((permission IS NOT NULL AND extension_permission IS NULL)
        OR (permission IS NULL AND extension_permission IS NOT NULL AND scope='projects')))
);

CREATE OR REPLACE FUNCTION iam_policy_json(target_scope text,target_id bigint,policy_effect text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'principal', b.principal::text,
        'grant', COALESCE(b.role,b.permission,b.extension_permission),
        'expiresAt', b.expires_at,
        'tag', CASE WHEN b.tag_key IS NOT NULL THEN jsonb_build_object('key',b.tag_key,'value',b.tag_value) END
    )) ORDER BY b.ordinal), '[]'::jsonb)
    FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,$3);
$$;

CREATE FUNCTION iam_set_extended_deny(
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
                   SELECT 1 FROM public.project_action_grants g WHERE (g.project,g.action)=($2,b."grant")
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
REVOKE ALL ON FUNCTION iam_set_extended_deny(text,bigint,bigint,jsonb,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION iam_set_tagged_policy(
    target_scope text,target_id bigint,policy_effect text,expected bigint,replacement jsonb,correlation text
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
    IF $3='deny' THEN RETURN public.iam_set_extended_deny($1,$2,$4,$5,$6); END IF;
    revision:=public.iam_set_policy($1,$2,$3,$4,$5,$6);
    IF revision>$4 THEN
        UPDATE public.iam_bindings b SET tag_key=entry->'tag'->>'key',tag_value=entry->'tag'->>'value'
        FROM jsonb_array_elements($5) WITH ORDINALITY AS input(entry,ordinal)
        WHERE (b.scope,b.resource,b.effect,b.ordinal)=($1,$2,$3,input.ordinal) AND entry ? 'tag';
    END IF;
    RETURN revision;
END;
$$;

CREATE OR REPLACE FUNCTION iam_effective_project(project_id bigint,caller bigint)
RETURNS TABLE (role text, denial text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT b.role,COALESCE(b.permission,b.extension_permission)
    FROM public.iam_bindings b JOIN public.iam_project_ancestry($1,$2) a
      ON (b.scope,b.resource) IN (('projects',a.project),('workspaces',a.workspace),('organizations',a.organization))
    JOIN public.iam_policy_subjects($2) s ON s.id=b.principal
    WHERE (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
      AND public.iam_tag_matches($1,b.effect,b.tag_key,b.tag_value);
$$;

CREATE FUNCTION iam_extension_denied(project_id bigint,caller bigint,requested_action text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.iam_bindings b JOIN public.iam_policy_subjects($2) s ON s.id=b.principal
        WHERE (b.scope,b.resource,b.effect,b.extension_permission)=('projects',$1,'deny',$3)
          AND $2=NULLIF(current_setting('cloud.principal',true),'')::bigint
          AND ($1::text=current_setting('cloud.project',true)
              OR $3=current_setting('cloud.extension_discovery_action',true))
          AND public.iam_tag_matches($1,b.effect,b.tag_key,b.tag_value)
    );
$$;
REVOKE ALL ON FUNCTION iam_extension_denied(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_extension_denied(bigint,bigint,text) TO spitzli_api;

CREATE FUNCTION iam_project_extension_permissions(project_id bigint) RETURNS TABLE (id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT DISTINCT g.action FROM public.project_action_grants g
    WHERE g.project=$1 AND public.iam_policy_admin('projects',$1);
$$;
REVOKE ALL ON FUNCTION iam_project_extension_permissions(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_project_extension_permissions(bigint) TO spitzli_api;
