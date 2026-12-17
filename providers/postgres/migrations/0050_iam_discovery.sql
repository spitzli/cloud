-- Return only projects visible through the caller's policy bindings. Never
-- expose the project list of a parent workspace as a side effect of a grant.
CREATE FUNCTION iam_list_projects(after_id bigint)
RETURNS TABLE (id bigint,name text,icon text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH caller AS MATERIALIZED (SELECT public.workspace_account_principal() AS id),
    targets AS (
        SELECT b.scope,b.resource FROM public.iam_bindings b
        JOIN public.iam_role_permissions r ON r.role=b.role AND r.permission='apps.read'
        CROSS JOIN caller c
        WHERE b.principal=c.id AND b.effect='allow'
          AND (b.expires_at IS NULL OR b.expires_at>EXTRACT(epoch FROM transaction_timestamp()))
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
        SELECT 1 FROM public.iam_bindings b WHERE b.principal=c.id AND b.effect='deny' AND b.permission='apps.read'
            AND (b.scope,b.resource) IN (('projects',p.id),('workspaces',p.organization),('organizations',active_org.id))
    )
    ORDER BY p.id LIMIT 51;
$$;
REVOKE ALL ON FUNCTION iam_list_projects(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_list_projects(bigint) TO spitzli_api;

-- A resource owner may inspect policies on ancestors they can administer.
-- For other ancestors, report neither policy data nor their principal IDs.
CREATE FUNCTION iam_visible_policy_ancestors(target_scope text,target_id bigint)
RETURNS TABLE (scope text,resource bigint,effect text,revision bigint,bindings jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH target_workspace AS (
        SELECT id FROM public.organizations WHERE $1='workspaces' AND id=$2
        UNION ALL
        SELECT organization FROM public.projects WHERE $1='projects' AND id=$2
    ), parents AS (
        SELECT 'workspaces'::text AS scope,id AS resource FROM target_workspace WHERE $1='projects'
        UNION ALL
        SELECT 'organizations',o.id FROM target_workspace t
        JOIN public.workspace_ownership w ON w.workspace=t.id
        JOIN public.cloud_organizations o ON o.id=w.organization AND o.archived_at IS NULL
    )
    SELECT p.scope,p.resource,p.effect,p.revision,public.iam_policy_json(p.scope,p.resource,p.effect)
    FROM parents a JOIN public.iam_policies p USING (scope,resource)
    WHERE public.iam_policy_admin($1,$2) AND public.iam_policy_admin(p.scope,p.resource)
    ORDER BY p.scope,p.resource,p.effect;
$$;
REVOKE ALL ON FUNCTION iam_visible_policy_ancestors(text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_visible_policy_ancestors(text,bigint) TO spitzli_api;
