-- Customer-managed roles use distinct values so an older API binary rejects
-- them instead of interpreting them as a broader legacy role.
ALTER TABLE project_roles ADD COLUMN customer_managed boolean NOT NULL DEFAULT false;
ALTER TABLE project_roles DROP CONSTRAINT project_roles_role_check;
ALTER TABLE project_roles ADD CHECK (
    (NOT customer_managed AND role IN ('viewer', 'deployer'))
    OR (customer_managed AND principal IS NOT NULL AND team IS NULL
        AND role IN ('project.reader', 'project.deployer', 'project.admin'))
);
CREATE UNIQUE INDEX project_roles_managed_principal ON project_roles (project, principal) WHERE customer_managed;

CREATE TABLE project_iam_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project bigint NOT NULL REFERENCES projects,
    actor bigint NOT NULL REFERENCES principals,
    target bigint NOT NULL REFERENCES principals,
    previous_role text,
    role text,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (previous_role IS DISTINCT FROM role)
);

ALTER TABLE project_iam_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION project_iam_authority(project_id bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE
        WHEN public.workspace_is_owner(p.organization) THEN 'owner'
        WHEN EXISTS (
            SELECT 1 FROM public.project_roles g
            JOIN public.workspace_memberships m ON m.workspace=p.organization AND m.principal=g.principal
            WHERE g.project=p.id AND g.principal=public.workspace_account_principal()
              AND g.customer_managed AND g.role='project.admin' AND m.revoked_at IS NULL
        ) THEN 'admin'
    END FROM public.projects p WHERE p.id=$1;
$$;
REVOKE ALL ON FUNCTION project_iam_authority(bigint) FROM PUBLIC;

CREATE FUNCTION list_project_iam_grants(project_id bigint, after_principal bigint)
RETURNS TABLE (workspace bigint, can_manage_admins boolean, principal bigint, email text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT p.organization, public.project_iam_authority(p.id)='owner', g.principal, g.email, g.role
    FROM public.projects p
    LEFT JOIN LATERAL (
        SELECT grant_row.principal, m.email, split_part(grant_row.role,'.',2) AS role
        FROM public.project_roles grant_row
        JOIN public.workspace_memberships m ON m.workspace=p.organization AND m.principal=grant_row.principal
        WHERE grant_row.project=p.id AND grant_row.principal>$2 AND grant_row.customer_managed
          AND m.revoked_at IS NULL
        ORDER BY grant_row.principal LIMIT 51
    ) g ON true
    WHERE p.id=$1 AND public.project_iam_authority(p.id) IS NOT NULL
    ORDER BY g.principal;
$$;
REVOKE ALL ON FUNCTION list_project_iam_grants(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_project_iam_grants(bigint,bigint) TO spitzli_api;

CREATE FUNCTION change_project_iam_grant(project_id bigint, target_id bigint, new_role text, correlation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    workspace_id bigint;
    parent_id bigint;
    current_parent bigint;
    authority text;
    previous text;
BEGIN
    IF public.project_iam_authority($1) IS NULL THEN RETURN NULL; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Project grant changes require read committed isolation';
    END IF;

    -- Inherited ownership can change even without a workspace membership edit.
    SELECT p.organization,w.organization INTO workspace_id,parent_id
      FROM public.projects p LEFT JOIN public.workspace_ownership w ON w.workspace=p.organization
      WHERE p.id=$1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF parent_id IS NOT NULL THEN
        PERFORM 1 FROM public.cloud_organizations o WHERE o.id=parent_id FOR UPDATE;
    END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=workspace_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT w.organization INTO current_parent FROM public.workspace_ownership w WHERE w.workspace=workspace_id;
    IF current_parent IS DISTINCT FROM parent_id THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE p.id=$1 AND p.organization=workspace_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    authority := public.project_iam_authority($1);
    IF authority IS NULL THEN RETURN NULL; END IF;

    SELECT split_part(g.role,'.',2) INTO previous FROM public.project_roles g
      WHERE (g.project,g.principal)=($1,$2) AND g.customer_managed;
    IF authority='admin' AND (previous='admin' OR $3='admin') THEN RETURN NULL; END IF;
    IF $3 IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
        WHERE (m.workspace,m.principal)=(workspace_id,$2) AND m.revoked_at IS NULL AND p.kind='user'
    ) THEN RETURN NULL; END IF;
    IF previous IS NOT DISTINCT FROM $3 THEN RETURN false; END IF;

    IF $3 IS NULL THEN
        DELETE FROM public.project_roles g WHERE (g.project,g.principal)=($1,$2) AND g.customer_managed;
    ELSE
        INSERT INTO public.project_roles (project,principal,role,customer_managed) VALUES ($1,$2,'project.'||$3,true)
        ON CONFLICT (project,principal) WHERE customer_managed DO UPDATE SET role=EXCLUDED.role;
    END IF;
    INSERT INTO public.project_iam_audit (project,actor,target,previous_role,role,request_id)
        VALUES ($1,actor_id,$2,previous,$3,$4);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION change_project_iam_grant(bigint,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_project_iam_grant(bigint,bigint,text,text) TO spitzli_api;

-- A re-invited member starts without direct project grants from their prior membership.
CREATE FUNCTION clear_removed_member_project_iam() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP='DELETE' OR NEW.revoked_at IS NOT NULL THEN
        DELETE FROM public.project_roles g USING public.projects p
        WHERE g.project=p.id AND p.organization=OLD.workspace AND g.principal=OLD.principal AND g.customer_managed;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION clear_removed_member_project_iam() FROM PUBLIC;

CREATE TRIGGER clear_removed_member_project_iam AFTER UPDATE OF revoked_at OR DELETE ON workspace_memberships
    FOR EACH ROW EXECUTE FUNCTION clear_removed_member_project_iam();
