-- Removing an organization member ends their direct access throughout this
-- organization, including grants made before membership. Do not copy these
-- privileges back on rejoin. Independent guest access elsewhere is unaffected.
CREATE OR REPLACE FUNCTION change_organization_member(org_id bigint, member_id bigint, new_role text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    old_role text;
    old_email text;
    spaces bigint[];
    owned_projects bigint[];
    removed_at timestamptz;
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    SELECT m.role,m.email INTO old_role,old_email FROM public.organization_memberships m
      WHERE m.organization=$1 AND m.principal=$2;
    IF NOT FOUND THEN RETURN -1; END IF;
    IF old_role='owner' AND $3 IS DISTINCT FROM 'owner' AND NOT EXISTS (
        SELECT 1 FROM public.organization_memberships m WHERE m.organization=$1 AND m.principal<>$2 AND m.role='owner'
    ) THEN RETURN 0; END IF;
    IF $3 IS NULL THEN
        -- Lock ancestors, direct membership and finally policy scopes, in
        -- stable order. Membership triggers also edit policies and delegations.
        spaces := ARRAY(SELECT w.workspace FROM public.workspace_ownership w WHERE w.organization=$1 ORDER BY 1);
        PERFORM 1 FROM public.workspaces w WHERE w.id=ANY(spaces) ORDER BY w.id FOR UPDATE;
        owned_projects := ARRAY(SELECT p.id FROM public.projects p WHERE p.workspace=ANY(spaces) ORDER BY p.id FOR UPDATE);
        PERFORM 1 FROM public.workspace_memberships m WHERE m.workspace=ANY(spaces) AND m.principal=$2
          ORDER BY m.workspace FOR UPDATE;
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('organizations',$1));
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('workspaces',w)) FROM unnest(spaces) w ORDER BY w;
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',p)) FROM unnest(owned_projects) p ORDER BY p;
        removed_at := clock_timestamp();

        UPDATE public.organization_invitations i SET closed_at=removed_at
          WHERE i.organization=$1 AND i.closed_at IS NULL AND (i.email=old_email OR i.created_by=$2);
        UPDATE public.workspace_invitations i SET revoked_at=removed_at
          WHERE i.workspace=ANY(spaces) AND i.revoked_at IS NULL AND i.accepted_at IS NULL
          AND (i.created_by=$2 OR i.email=old_email OR EXISTS (
              SELECT FROM public.workspace_memberships m
              WHERE m.workspace=i.workspace AND m.principal=$2 AND m.email=i.email));
        -- A remaining parent owner can administer a workspace even if its
        -- only direct owner was the departing member.
        WITH revoked AS (
            UPDATE public.workspace_memberships m SET revoked_at=removed_at
              WHERE m.workspace=ANY(spaces) AND m.principal=$2 AND m.revoked_at IS NULL
              RETURNING m.workspace
        )
        INSERT INTO public.workspace_membership_audit(workspace,actor,target,action,request_id)
            SELECT workspace,actor_id,$2,'workspace.member.revoked',$4 FROM revoked;

        DELETE FROM public.project_roles WHERE project=ANY(owned_projects) AND principal=$2;
        DELETE FROM public.workload_log_grants WHERE project=ANY(owned_projects) AND principal=$2;
        DELETE FROM public.build_log_grants WHERE project=ANY(owned_projects) AND principal=$2;
        DELETE FROM public.project_action_grants WHERE project=ANY(owned_projects) AND principal=$2;
        UPDATE public.mcp_delegation_permissions p SET revoked_at=removed_at FROM public.mcp_delegations d
          WHERE p.project=ANY(owned_projects) AND p.delegation=d.id AND d.principal=$2 AND p.revoked_at IS NULL;

        WITH revoked AS (
            UPDATE public.instance_viewer_grants g SET revoked_at=removed_at,revoked_by=actor_id
              FROM public.instances i WHERE i.id=g.instance AND i.organization=$1
              AND g.principal=$2 AND g.revoked_at IS NULL RETURNING g.id,g.instance
        )
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
            SELECT instance,'revoke',id,actor_id,$4 FROM revoked;
        DELETE FROM public.organization_memberships m WHERE m.organization=$1 AND m.principal=$2;
    ELSE
        UPDATE public.organization_memberships m SET role=$3 WHERE m.organization=$1 AND m.principal=$2;
    END IF;
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES($1,actor_id,$2,CASE WHEN $3 IS NULL THEN 'organization.member.revoked'
               ELSE 'organization.member.role_changed' END,$4);
    RETURN 1;
END;
$$;
