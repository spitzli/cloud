ALTER TABLE workspace_roles DROP CONSTRAINT workspace_roles_permissions_check;

-- Existing update grants already covered deployments. Preserve their meaning,
-- including invitations pinned to the same effective role revision.
UPDATE workspace_roles
    SET permissions=array_append(permissions,'apps.deploy')
    WHERE 'apps.update'=ANY(permissions);

ALTER TABLE workspace_roles ADD CONSTRAINT workspace_roles_permissions_check CHECK (
    cardinality(permissions) BETWEEN 1 AND 5
    AND array_position(permissions,NULL) IS NULL
    AND permissions <@ ARRAY['apps.read','apps.create','apps.update','apps.delete','apps.deploy']
    AND cardinality(permissions) = ('apps.read'=ANY(permissions))::integer
        + ('apps.create'=ANY(permissions))::integer + ('apps.update'=ANY(permissions))::integer
        + ('apps.delete'=ANY(permissions))::integer + ('apps.deploy'=ANY(permissions))::integer
);

-- A background handoff has a fenced, persisted actor rather than an OIDC
-- session. Lock its current membership and custom grant before accepting
-- deployment. NULL denies the handoff; false allows the normal role check.
CREATE FUNCTION build_workspace_deploy_grant(
    project_id bigint, build_id bigint, expected_attempt integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    workspace_id bigint;
    principal_id bigint;
    from_webhook boolean;
    membership public.workspace_memberships%ROWTYPE;
    approved boolean;
BEGIN
    SELECT p.organization,b.actor,b.webhook_integration IS NOT NULL
    INTO workspace_id,principal_id,from_webhook
    FROM public.app_builds b JOIN public.projects p ON p.id=b.project
    WHERE (b.project,b.id,b.attempts)=($1,$2,$3)
      AND b.project::text=current_setting('cloud.project',true)
      AND b.actor::text=current_setting('cloud.principal',true)
      AND b.state=2 AND b.lease_until>clock_timestamp();
    IF NOT FOUND THEN RETURN NULL; END IF;

    SELECT * INTO membership FROM public.workspace_memberships m
      WHERE m.workspace=workspace_id AND m.principal=principal_id FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF membership.revoked_at IS NOT NULL THEN RETURN NULL; END IF;
    IF membership.custom_role IS NULL OR from_webhook THEN RETURN false; END IF;

    SELECT 'apps.deploy'=ANY(r.permissions) AND r.disabled_at IS NULL
    INTO approved FROM public.workspace_roles r
    WHERE (r.workspace,r.id)=(workspace_id,membership.custom_role) FOR SHARE;
    RETURN COALESCE(approved,false);
END;
$$;
REVOKE ALL ON FUNCTION build_workspace_deploy_grant(bigint,bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION build_workspace_deploy_grant(bigint,bigint,integer) TO spitzli_api;
