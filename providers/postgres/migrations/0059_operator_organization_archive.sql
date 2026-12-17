-- An archived organization is authoritative for everything it owns: no grant
-- on its workspaces or projects may remain effective, whatever its source.
CREATE FUNCTION cloud_workspace_archived(workspace_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_ownership w
        JOIN public.cloud_organizations o ON o.id=w.organization
        WHERE w.workspace=$1 AND o.archived_at IS NOT NULL
    );
$$;
CREATE FUNCTION cloud_project_archived(project_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.projects p WHERE p.id=$1 AND public.cloud_workspace_archived(p.organization)
    );
$$;
REVOKE ALL ON FUNCTION cloud_workspace_archived(bigint), cloud_project_archived(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_workspace_archived(bigint), cloud_project_archived(bigint) TO spitzli_api;

-- ponytail: per-row function call; index-backed lookups, denormalize if listings get slow.
CREATE POLICY api_unarchived_project ON projects AS RESTRICTIVE TO spitzli_api
    USING (NOT public.cloud_workspace_archived(organization));
CREATE POLICY api_unarchived_workspace ON organizations AS RESTRICTIVE TO spitzli_api
    USING (NOT public.cloud_workspace_archived(id));

-- Every project-scoped actor binding consults this function.
ALTER FUNCTION workspace_project_membership(bigint,bigint) RENAME TO workspace_project_membership_unarchived;
REVOKE ALL ON FUNCTION workspace_project_membership_unarchived(bigint,bigint) FROM spitzli_api;
CREATE FUNCTION workspace_project_membership(project_id bigint, caller bigint) RETURNS boolean
LANGUAGE sql STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE WHEN public.cloud_project_archived($1) THEN true
        ELSE public.workspace_project_membership_unarchived($1,$2) END;
$$;
REVOKE ALL ON FUNCTION workspace_project_membership(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_project_membership(bigint,bigint) TO spitzli_api;

CREATE OR REPLACE FUNCTION workspace_project_blocked(project_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT public.cloud_project_archived($1) OR EXISTS (
        SELECT 1 FROM public.workspace_memberships m JOIN public.projects p ON p.organization=m.workspace
        WHERE p.id=$1 AND m.principal=NULLIF(current_setting('cloud.principal', true),'')::bigint
          AND m.revoked_at IS NOT NULL
    );
$$;

-- Keep organization-level denies after archiving; never drop them.
CREATE OR REPLACE FUNCTION iam_project_ancestry(project_id bigint,caller bigint)
RETURNS TABLE (project bigint,workspace bigint,organization bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT p.id, p.organization, o.organization
    FROM public.projects p LEFT JOIN public.workspace_ownership o ON o.workspace=p.organization
    WHERE p.id=$1 AND p.id::text=current_setting('cloud.project',true)
      AND $2=NULLIF(current_setting('cloud.principal',true),'')::bigint;
$$;

CREATE OR REPLACE FUNCTION iam_resolve_project_action(project_id bigint,caller bigint,permission_id text)
RETURNS TABLE (role text,denial text,custom_granted boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT e.role,e.denial,EXISTS (
        SELECT 1 FROM public.iam_custom_roles r JOIN public.iam_role_permissions p ON p.role=r.id
        WHERE r.id=e.role AND NOT r.disabled AND p.permission=$3
    )
    FROM public.iam_effective_project($1,$2) e
    UNION ALL
    SELECT NULL,$3,false WHERE public.cloud_project_archived($1);
$$;

CREATE OR REPLACE FUNCTION iam_policy_subjects(caller bigint) RETURNS TABLE (id bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT $1 WHERE $1 IS NOT NULL
    UNION ALL
    SELECT g.id FROM public.iam_group_members m JOIN public.iam_groups g ON g.id=m.group_id
    JOIN public.organization_memberships o ON o.organization=g.organization AND o.principal=m.principal
    JOIN public.cloud_organizations c ON c.id=g.organization AND c.archived_at IS NULL
    WHERE m.principal=$1;
$$;

-- ponytail: filtering after LIMIT 51 can shorten a page; archive removes the
-- bindings that would list these projects, so this is defense in depth.
ALTER FUNCTION iam_list_projects(bigint) RENAME TO iam_list_projects_unarchived;
REVOKE ALL ON FUNCTION iam_list_projects_unarchived(bigint) FROM spitzli_api;
CREATE FUNCTION iam_list_projects(after_id bigint)
RETURNS TABLE (id bigint,name text,icon text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT l.id,l.name,l.icon FROM public.iam_list_projects_unarchived($1) l
    WHERE NOT public.cloud_project_archived(l.id) ORDER BY l.id;
$$;
REVOKE ALL ON FUNCTION iam_list_projects(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION iam_list_projects(bigint) TO spitzli_api;

-- Workload exchange and invitation acceptance lock the workspace row first;
-- archive holds that lock, so the check below sees a committed archive.
ALTER FUNCTION issue_workload_token(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text)
    RENAME TO issue_workload_token_unarchived;
REVOKE ALL ON FUNCTION issue_workload_token_unarchived(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text)
    FROM spitzli_api;
CREATE FUNCTION issue_workload_token(
    workspace_id bigint, provider_id bigint, binding_id bigint, verified_audience text,
    verified_owner text, verified_repo text, verified_subject text, assertion_expiry bigint,
    assertion_digest bytea, assertion_id_digest bytea, token_digest bytea, correlation text
) RETURNS TABLE (project_id bigint, lifetime bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM id FROM public.organizations WHERE id=$1 FOR UPDATE;
    IF NOT FOUND OR public.cloud_workspace_archived($1) THEN RETURN; END IF;
    RETURN QUERY SELECT * FROM public.issue_workload_token_unarchived($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);
END;
$$;
REVOKE ALL ON FUNCTION issue_workload_token(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION issue_workload_token(bigint,bigint,bigint,text,text,text,text,bigint,bytea,bytea,bytea,text) TO spitzli_api;

ALTER FUNCTION authorize_workload_app_list(bytea,bigint) RENAME TO authorize_workload_app_list_unarchived;
REVOKE ALL ON FUNCTION authorize_workload_app_list_unarchived(bytea,bigint) FROM spitzli_api;
CREATE FUNCTION authorize_workload_app_list(token_digest bytea, project_id bigint)
RETURNS TABLE (workspace_id bigint, service_account_id bigint, binding_id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE granted record;
BEGIN
    FOR granted IN SELECT * FROM public.authorize_workload_app_list_unarchived($1,$2) LOOP
        IF NOT public.cloud_workspace_archived(granted.workspace_id) THEN
            workspace_id := granted.workspace_id;
            service_account_id := granted.service_account_id;
            binding_id := granted.binding_id;
            RETURN NEXT;
        END IF;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION authorize_workload_app_list(bytea,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION authorize_workload_app_list(bytea,bigint) TO spitzli_api;

ALTER FUNCTION accept_workspace_invitation(bytea,text,text) RENAME TO accept_workspace_invitation_unarchived;
REVOKE ALL ON FUNCTION accept_workspace_invitation_unarchived(bytea,text,text) FROM spitzli_api;
CREATE FUNCTION accept_workspace_invitation(secret_hash bytea, verified_email text, correlation text)
RETURNS TABLE (workspace_id bigint, principal_id bigint, workspace_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target_workspace bigint;
BEGIN
    SELECT i.workspace INTO target_workspace FROM public.workspace_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=target_workspace FOR UPDATE;
    IF public.cloud_workspace_archived(target_workspace) THEN RETURN; END IF;
    RETURN QUERY SELECT * FROM public.accept_workspace_invitation_unarchived($1,$2,$3);
END;
$$;
REVOKE ALL ON FUNCTION accept_workspace_invitation(bytea,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accept_workspace_invitation(bytea,text,text) TO spitzli_api;

-- Staff are not Core principals, so organization_audit cannot record them.
CREATE TABLE operator_organization_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization bigint NOT NULL REFERENCES cloud_organizations,
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    action text NOT NULL CHECK (action IN ('organization.archived')),
    request_id text NOT NULL UNIQUE CHECK (request_id ~ '^[0-9a-f]{32}$'),
    external_organization text CHECK (octet_length(external_organization) BETWEEN 1 AND 256),
    revoked_memberships integer NOT NULL CHECK (revoked_memberships >= 0),
    closed_invitations integer NOT NULL CHECK (closed_invitations >= 0),
    removed_bindings integer NOT NULL CHECK (removed_bindings >= 0),
    revoked_credentials integer NOT NULL CHECK (revoked_credentials >= 0),
    at timestamptz NOT NULL
);
ALTER TABLE operator_organization_audit ENABLE ROW LEVEL SECURITY;

-- Archive an onboarded organization and retire all access to what it owns.
-- expected_external must equal the linked provider organization, or be NULL
-- when no link exists. A retry after success compares against the audit.
CREATE FUNCTION operator_archive_onboarded_organization(
    org_id bigint, correlation text, actor_issuer text, actor_subject text,
    instance_name text, canonical_issuer text, expected_external text
) RETURNS TABLE (status text, external_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    archived timestamptz;
    link public.identity_organization_links%ROWTYPE;
    workspaces bigint[];
    owned_projects bigint[];
    previous text;
    memberships integer := 0;
    invitations integer := 0;
    bindings integer := 0;
    credentials integer := 0;
    n integer;
    now_at timestamptz;
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Organization archive requires read committed isolation';
    END IF;
    SELECT o.archived_at INTO archived FROM public.cloud_organizations o
        WHERE o.id=$1 AND EXISTS (SELECT 1 FROM public.organization_onboardings r WHERE r.organization=o.id)
        FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text; RETURN; END IF;
    SELECT array_agg(w.workspace ORDER BY w.workspace) INTO workspaces
        FROM public.workspace_ownership w WHERE w.organization=$1;
    workspaces := coalesce(workspaces,'{}');
    PERFORM 1 FROM public.organizations w WHERE w.id=ANY(workspaces) ORDER BY w.id FOR UPDATE;
    SELECT array_agg(p.id ORDER BY p.id) INTO owned_projects FROM public.projects p WHERE p.organization=ANY(workspaces);
    owned_projects := coalesce(owned_projects,'{}');
    now_at := clock_timestamp();

    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1 FOR UPDATE;
    IF link.state IN ('pending','unknown') THEN RETURN QUERY SELECT 'busy'::text,NULL::text; RETURN; END IF;
    IF link.state='linked' THEN
        IF link.provider_instance<>$5 OR link.issuer<>$6 THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text; RETURN;
        END IF;
        IF $7 IS DISTINCT FROM link.external_id THEN RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN; END IF;
    ELSIF archived IS NOT NULL THEN
        SELECT a.external_organization INTO previous FROM public.operator_organization_audit a
            WHERE a.organization=$1 ORDER BY a.id LIMIT 1;
        IF $7 IS DISTINCT FROM previous THEN RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN; END IF;
    ELSIF $7 IS NOT NULL THEN
        RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN;
    END IF;

    -- Same lock order as policy edits: organization, workspaces, projects.
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('organizations',$1));
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('workspaces',w)) FROM unnest(workspaces) w ORDER BY w;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',p)) FROM unnest(owned_projects) p ORDER BY p;

    IF link.state='linked' THEN
        UPDATE public.identity_organization_links l
            SET state='detached',external_id=NULL,external_name=NULL,revision=l.revision+1,request_id=$2
            WHERE l.organization=$1;
        INSERT INTO public.identity_organization_link_audit
            (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
            VALUES ($2,$1,link.provider_instance,link.issuer,$3,$4,'detach','applied',link.external_id,now_at);
        previous := link.external_id;
    END IF;

    -- Membership removal triggers clear member IAM bindings, groups,
    -- delegations, impersonation and customer-managed project roles.
    DELETE FROM public.organization_memberships m WHERE m.organization=$1;
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;
    UPDATE public.workspace_memberships m SET revoked_at=now_at
        WHERE m.workspace=ANY(workspaces) AND m.revoked_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;
    DELETE FROM public.members m USING public.teams t WHERE m.team=t.id AND t.organization=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;

    UPDATE public.workspace_invitations i SET revoked_at=now_at
        WHERE i.workspace=ANY(workspaces) AND i.revoked_at IS NULL AND i.accepted_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; invitations := invitations+n;
    UPDATE public.organization_invitations i SET closed_at=now_at WHERE i.organization=$1 AND i.closed_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; invitations := invitations+n;

    WITH removed AS (
        DELETE FROM public.iam_bindings b WHERE b.effect='allow' AND (
            (b.scope='organizations' AND b.resource=$1)
            OR (b.scope='workspaces' AND b.resource=ANY(workspaces))
            OR (b.scope='projects' AND b.resource=ANY(owned_projects)))
        RETURNING b.scope,b.resource
    ), bumped AS (
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r)
    )
    SELECT count(*) INTO n FROM removed;
    bindings := bindings+n;
    DELETE FROM public.project_roles r WHERE r.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.build_webhook_actors a WHERE a.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.workload_log_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.build_log_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.project_action_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    UPDATE public.mcp_delegation_permissions d SET revoked_at=now_at
        WHERE d.project=ANY(owned_projects) AND d.revoked_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;

    DELETE FROM public.workload_identity_tokens t WHERE t.workspace=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    DELETE FROM public.iam_service_account_tokens t WHERE t.workspace=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
        WHERE i.workspace=ANY(workspaces) AND i.enabled;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_grants g SET disabled_at=now_at WHERE g.workspace=ANY(workspaces) AND g.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_bindings b SET disabled_at=now_at WHERE b.workspace=ANY(workspaces) AND b.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_providers p SET disabled_at=now_at WHERE p.workspace=ANY(workspaces) AND p.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_service_accounts s SET disabled_at=now_at WHERE s.workspace=ANY(workspaces) AND s.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;

    IF archived IS NULL OR memberships+invitations+bindings+credentials>0 OR link.state='linked' THEN
        UPDATE public.cloud_organizations SET archived_at=coalesce(archived_at,now_at) WHERE id=$1;
        INSERT INTO public.operator_organization_audit
            (organization,staff_issuer,staff_subject,action,request_id,external_organization,
             revoked_memberships,closed_invitations,removed_bindings,revoked_credentials,at)
            VALUES ($1,$3,$4,'organization.archived',$2,previous,memberships,invitations,bindings,credentials,now_at);
    END IF;
    RETURN QUERY SELECT 'archived'::text,previous;
END;
$$;

-- Runs under the operator configuration role, granted by installation
-- provisioning like the other identity organization functions.
REVOKE ALL ON FUNCTION operator_archive_onboarded_organization(bigint,text,text,text,text,text,text) FROM PUBLIC;
