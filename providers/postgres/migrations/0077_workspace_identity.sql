-- Keep the applied 0003–0076 checksums intact. No implicit conversion of a
-- group grant into a permanent per-user grant. Reconcile old fixtures first.
LOCK TABLE public.teams, public.members, public.project_roles IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
    IF EXISTS (SELECT FROM public.teams) THEN
        RAISE EXCEPTION 'Legacy teams require explicit reconciliation before migration 77'
            USING HINT='Recreate authorized grants with scoped IAM groups and retire the old teams.';
    END IF;
END $$;

ALTER POLICY api_project_role ON public.project_roles USING (
    (NULLIF(current_setting('cloud.project', true), '') IS NULL
        OR project = NULLIF(current_setting('cloud.project', true), '')::bigint)
    AND principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);
ALTER POLICY api_account_projects ON public.projects USING (
    current_setting('cloud.account_listing', true) = '1'
    AND current_setting('cloud.project', true) = ''
    AND EXISTS (
        SELECT 1 FROM public.project_roles r WHERE r.project = projects.id
          AND r.principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
    )
);
ALTER TABLE public.project_roles DROP COLUMN team,
    ALTER COLUMN principal SET NOT NULL,
    ADD PRIMARY KEY (project,principal,role),
    ADD CHECK ((NOT customer_managed AND role IN ('viewer','deployer'))
        OR (customer_managed AND role IN ('project.reader','project.deployer','project.admin')));
DROP POLICY api_team ON public.teams;
DROP TABLE public.members;
DROP TABLE public.teams;

-- Memberships and ownership have independent lifecycles and RLS.
ALTER TABLE public.organizations RENAME TO workspaces;
ALTER TABLE public.cloud_organizations RENAME TO organizations;
ALTER TABLE public.projects RENAME COLUMN organization TO workspace;

-- PostgreSQL tracks OIDs in constraints and policies. Stored SQL and PL/pgSQL
-- bodies instead resolve names at execution. Rebind those bodies explicitly,
-- keeping their signatures, execution privileges and search paths.

CREATE OR REPLACE FUNCTION public.accept_organization_invitation(digest bytea, recipient text, correlation text)
 RETURNS TABLE(id bigint, role text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE actor_id bigint := public.workspace_account_principal();
DECLARE org_id bigint;
DECLARE invitation public.organization_invitations%ROWTYPE;
DECLARE issuer_role text;
BEGIN
    IF actor_id IS NULL THEN RETURN; END IF;
    SELECT i.organization INTO org_id FROM public.organization_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.organizations o WHERE o.id=org_id AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO invitation FROM public.organization_invitations i WHERE i.token_hash=$1 FOR UPDATE;
    IF NOT FOUND OR invitation.email<>$2 OR invitation.closed_at IS NOT NULL
       OR invitation.expires_at<=clock_timestamp() OR EXISTS (
           SELECT 1 FROM public.organization_memberships m WHERE m.organization=org_id AND m.principal=actor_id
       ) THEN RETURN; END IF;
    SELECT m.role INTO issuer_role FROM public.organization_memberships m
        WHERE m.organization=org_id AND m.principal=invitation.created_by;
    IF issuer_role IS DISTINCT FROM 'owner' AND NOT (coalesce(issuer_role,'')='admin' AND invitation.role='member') THEN RETURN; END IF;
    UPDATE public.organization_invitations i SET closed_at=clock_timestamp(),accepted_by=actor_id
        WHERE i.id=invitation.id;
    INSERT INTO public.organization_memberships(organization,principal,email,role)
        VALUES(org_id,actor_id,$2,invitation.role);
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES(org_id,actor_id,invitation.id,'organization.member.joined',$3);
    RETURN QUERY SELECT org_id,invitation.role;
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_resource_transfer(offer_id bigint, correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    offer public.resource_transfers%ROWTYPE;
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    SELECT t.* INTO offer FROM public.resource_transfers t WHERE t.id=$1;
    IF NOT FOUND OR public.resource_transfer_destination(offer.destination_account,offer.destination_organization,
        offer.destination_workspace,actor_id) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF offer.status='accepted' AND offer.accepted_by=actor_id THEN RETURN 1; END IF;
    IF NOT public.lock_transfer_resources(offer.workspace,offer.destination_workspace,offer.destination_organization,
        offer.project) THEN
        IF EXISTS (SELECT 1 FROM public.resource_transfers t WHERE t.id=$1 AND t.status='accepted'
            AND t.accepted_by=actor_id) THEN RETURN 1; END IF;
        RETURN 0;
    END IF;
    SELECT t.* INTO offer FROM public.resource_transfers t WHERE t.id=$1 FOR UPDATE;
    IF NOT FOUND OR public.resource_transfer_destination(offer.destination_account,offer.destination_organization,
        offer.destination_workspace,actor_id) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF offer.status='accepted' AND offer.accepted_by=actor_id THEN RETURN 1; END IF;
    IF offer.status<>'pending' OR offer.expires_at<=clock_timestamp()
        OR public.workspace_owner_authority(offer.workspace,offer.proposed_by) IS DISTINCT FROM true THEN RETURN 0; END IF;

    IF offer.project IS NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.workspace_ownership w WHERE w.workspace=offer.workspace
              AND (w.account,w.organization) IS NOT DISTINCT FROM (offer.source_account,offer.source_organization)
        ) OR (offer.source_account IS DISTINCT FROM offer.proposed_by
              AND NOT public.transfer_organization_owner(offer.source_organization,offer.proposed_by)) THEN RETURN 0; END IF;
        UPDATE public.workspace_ownership w SET account=offer.destination_account,organization=offer.destination_organization
            WHERE w.workspace=offer.workspace;
        DELETE FROM public.personal_workspaces w WHERE (w.workspace,w.principal)=(offer.workspace,offer.source_account);
        INSERT INTO public.workspace_memberships(workspace,principal,role,joined_at)
            VALUES(offer.workspace,actor_id,'owner',clock_timestamp())
            ON CONFLICT(workspace,principal) DO UPDATE SET role='owner',custom_role=NULL,revoked_at=NULL;
    ELSE
        IF NOT public.project_is_transferable(offer.project) THEN RETURN -2; END IF;
        UPDATE public.projects p SET workspace=offer.destination_workspace
            WHERE p.id=offer.project AND p.workspace=offer.workspace;
        IF NOT FOUND THEN RETURN 0; END IF;
    END IF;
    UPDATE public.resource_transfers t SET status='accepted',accepted_by=actor_id WHERE t.id=$1;
    INSERT INTO public.resource_transfer_audit(transfer,actor,action,request_id)
        VALUES($1,actor_id,'transfer.accepted',$2);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_workspace_invitation(secret_hash bytea, verified_email text, correlation text)
 RETURNS TABLE(workspace_id bigint, principal_id bigint, workspace_role text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE target_workspace bigint;
BEGIN
    SELECT i.workspace INTO target_workspace FROM public.workspace_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=target_workspace FOR UPDATE;
    IF public.cloud_workspace_archived(target_workspace) THEN RETURN; END IF;
    RETURN QUERY SELECT * FROM public.accept_workspace_invitation_unarchived($1,$2,$3);
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_workspace_invitation_unarchived(secret_hash bytea, verified_email text, correlation text)
 RETURNS TABLE(workspace_id bigint, principal_id bigint, workspace_role text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    target_workspace bigint;
    invitation public.workspace_invitations%ROWTYPE;
    membership public.workspace_memberships%ROWTYPE;
    checked_at timestamptz;
BEGIN
    IF actor_id IS NULL THEN RETURN; END IF;
    SELECT i.workspace INTO target_workspace FROM public.workspace_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=target_workspace FOR UPDATE;
    SELECT * INTO invitation FROM public.workspace_invitations i WHERE i.token_hash=$1 FOR UPDATE;
    checked_at := clock_timestamp();
    IF NOT FOUND OR invitation.email<>$2 OR invitation.expires_at<=checked_at
        OR invitation.accepted_at IS NOT NULL OR invitation.revoked_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM public.personal_workspaces w WHERE w.workspace=target_workspace AND w.principal=actor_id)
    THEN
        RETURN;
    END IF;
    IF invitation.custom_role IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.workspace_roles r WHERE (r.workspace,r.id)=(target_workspace,invitation.custom_role)
          AND r.revision=invitation.role_revision AND r.disabled_at IS NULL
    ) THEN RETURN; END IF;
    SELECT m.* INTO membership FROM public.workspace_memberships m
      WHERE m.workspace=target_workspace AND m.principal=actor_id FOR UPDATE;
    IF FOUND AND (membership.revoked_at IS NULL OR invitation.created_at<=membership.revoked_at) THEN RETURN; END IF;
    INSERT INTO public.workspace_memberships (workspace,principal,email,role,custom_role,joined_at)
      VALUES (target_workspace,actor_id,invitation.email,invitation.role,invitation.custom_role,checked_at)
      ON CONFLICT (workspace,principal) DO UPDATE SET
        email=excluded.email,role=excluded.role,custom_role=excluded.custom_role,joined_at=excluded.joined_at,revoked_at=NULL;
    UPDATE public.workspace_invitations SET accepted_at=checked_at,accepted_by=actor_id WHERE id=invitation.id;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,invitation,action,request_id,role_ref)
        VALUES (target_workspace,actor_id,actor_id,invitation.id,'workspace.member.joined',$3,
          COALESCE(invitation.role,invitation.custom_role::text));
    RETURN QUERY SELECT target_workspace,actor_id,COALESCE(invitation.role,invitation.custom_role::text);
END;
$function$;

CREATE OR REPLACE FUNCTION public.account_organization_admitted(canonical_issuer text, external text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (SELECT 1 FROM public.identity_organization_links l
            JOIN public.organizations o ON o.id=l.organization
            WHERE l.issuer=public.customer_issuer($1) AND l.external_id=$2
              AND l.state='linked' AND o.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM public.customer_invitations c
            WHERE c.issuer=public.customer_issuer($1) AND c.external_id=$2
              AND c.state='invited' AND c.expires_at>clock_timestamp());
$function$;

CREATE OR REPLACE FUNCTION public.archive_cloud_organization(org_id bigint, correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.workspace_ownership WHERE organization=$1) THEN RETURN 0; END IF;
    IF EXISTS (SELECT 1 FROM public.identity_organization_links l WHERE l.organization=$1 AND l.state<>'detached')
    THEN RETURN 2; END IF;
    UPDATE public.organizations SET archived_at=clock_timestamp() WHERE id=$1;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.archived',$2);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.authorize_workload_app_list_unarchived(token_digest bytea, project_id bigint)
 RETURNS TABLE(workspace_id bigint, service_account_id bigint, binding_id bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE target_workspace bigint;
BEGIN
    SELECT t.workspace INTO target_workspace FROM public.workload_identity_tokens t
      JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(t.workspace,t.binding)
    WHERE t.token_hash=$1 AND g.project=$2 AND t.expires_at>clock_timestamp();
    IF NOT FOUND THEN RETURN; END IF;
    -- Keep the authorization and the subsequent RLS-scoped app read ordered against revocation.
    PERFORM id FROM public.workspaces WHERE id=target_workspace FOR SHARE;
    RETURN QUERY
        SELECT t.workspace,s.id,b.id FROM public.workload_identity_tokens t
          JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(t.workspace,t.binding)
          JOIN public.workload_identity_bindings b ON (b.workspace,b.id)=(g.workspace,g.binding)
          JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
          JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
        WHERE t.token_hash=$1 AND g.project=$2 AND t.expires_at>clock_timestamp()
          AND g.disabled_at IS NULL AND b.disabled_at IS NULL AND s.disabled_at IS NULL AND p.disabled_at IS NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.begin_identity_organization_binding(org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text, desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text)
 RETURNS TABLE(status text, provisioning_key text, proposed_name text, operation text, target_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    org_name text;
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
    stable_name text;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    SELECT o.name INTO org_name FROM public.organizations o
        WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN
        RETURN QUERY SELECT 'stale'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF link.state IN ('pending','unknown','linked')
       AND (link.provider_instance<>$3 OR link.issuer<>$4) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF link.state='linked' OR (link.state='pending' AND link.started_at>clock_timestamp()-interval '2 minutes') THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF $5='reconcile' THEN
        IF link.state IS NULL OR link.state NOT IN ('pending','unknown') THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
            RETURN;
        END IF;
        next_operation := link.operation;
        next_target := link.target_id;
        UPDATE public.identity_organization_link_audit a SET outcome='unknown',finished_at=clock_timestamp()
            WHERE a.request_id=link.request_id AND a.outcome='pending';
    ELSIF $5 NOT IN ('link','provision') OR link.state IN ('pending','unknown') THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    stable_name := link.provisioning_name;
    IF next_operation='provision' THEN
        stable_name := coalesce(stable_name,org_name);
    END IF;
    INSERT INTO public.identity_organization_links
        (organization,provider_instance,issuer,revision,provisioning_key,provisioning_name,state,operation,target_id,request_id)
        VALUES ($1,$3,$4,1,$7,stable_name,'pending',next_operation,next_target,$8)
        ON CONFLICT(organization) DO UPDATE SET
          provider_instance=$3,issuer=$4,revision=link.revision+1,provisioning_name=stable_name,
          state='pending',operation=next_operation,target_id=next_target,request_id=$8,started_at=clock_timestamp();
    INSERT INTO public.identity_organization_link_audit
        (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,target_id)
        VALUES ($8,$1,$3,$4,$9,$10,$5,'pending',next_target);
    RETURN QUERY SELECT 'pending'::text,coalesce(link.provisioning_key,$7),stable_name,next_operation,next_target;
END;
$function$;

CREATE OR REPLACE FUNCTION public.begin_scoped_identity_organization_binding(org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text, desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text, allowed_ids text[], allow_provisioning boolean)
 RETURNS TABLE(status text, provisioning_key text, proposed_name text, operation text, target_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    PERFORM 1 FROM public.organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN
        RETURN QUERY SELECT 'stale'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF $5='reconcile' AND link.state IN ('pending','unknown') THEN
        IF link.provider_instance<>$3 OR link.issuer<>$4 THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
            RETURN;
        END IF;
        next_operation := link.operation;
        next_target := link.target_id;
    END IF;
    IF next_operation='provision' AND link.provisioning_key LIKE 'organization-invite-%' THEN
        RETURN QUERY SELECT 'managed'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF (next_operation='provision' AND (NOT coalesce($12,false) OR $11 IS NOT NULL))
       OR (next_operation='link' AND $11 IS NOT NULL AND NOT coalesce(next_target=ANY($11),false)) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    RETURN QUERY SELECT *
        FROM public.begin_identity_organization_binding($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
END;
$function$;

CREATE OR REPLACE FUNCTION public.block_transfer_with_instances()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE live boolean;
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        live := EXISTS (SELECT 1 FROM public.instances i WHERE i.project=OLD.id AND i.state<>'deleted');
    ELSE
        live := EXISTS (SELECT 1 FROM public.instances i JOIN public.projects p ON p.id=i.project
            WHERE p.workspace=OLD.workspace AND i.state<>'deleted');
    END IF;
    IF live THEN
        RAISE EXCEPTION 'Instances keep their project and workspace' USING ERRCODE='object_in_use';
    END IF;
    RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.build_workspace_deploy_grant(project_id bigint, build_id bigint, expected_attempt integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    workspace_id bigint;
    principal_id bigint;
    from_webhook boolean;
    membership public.workspace_memberships%ROWTYPE;
    approved boolean;
BEGIN
    SELECT p.workspace,b.actor,b.webhook_integration IS NOT NULL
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
$function$;

CREATE OR REPLACE FUNCTION public.change_project_iam_grant(project_id bigint, target_id bigint, new_role text, correlation text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
    SELECT p.workspace,w.organization INTO workspace_id,parent_id
      FROM public.projects p LEFT JOIN public.workspace_ownership w ON w.workspace=p.workspace
      WHERE p.id=$1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF parent_id IS NOT NULL THEN
        PERFORM 1 FROM public.organizations o WHERE o.id=parent_id FOR UPDATE;
    END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=workspace_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT w.organization INTO current_parent FROM public.workspace_ownership w WHERE w.workspace=workspace_id;
    IF current_parent IS DISTINCT FROM parent_id THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE p.id=$1 AND p.workspace=workspace_id FOR UPDATE;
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
$function$;

CREATE OR REPLACE FUNCTION public.check_workspace_parent()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    enabled boolean;
    target bigint;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR SHARE;
    IF NOT enabled THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'organizations' THEN
        target := NEW.id;
    ELSE
        target := OLD.workspace;
    END IF;
    IF EXISTS (SELECT 1 FROM public.workspaces WHERE id=target)
       AND NOT EXISTS (SELECT 1 FROM public.workspace_ownership WHERE workspace=target AND organization IS NOT NULL)
    THEN RAISE EXCEPTION 'organization-owned workspace required' USING ERRCODE='23514'; END IF;
    RETURN NULL;
END
$function$;

CREATE OR REPLACE FUNCTION public.claim_instance_job(runners text[])
 RETURNS TABLE(job bigint, kind text, instance bigint, organization bigint, offering text, revision integer, generation bigint, slug text, address text, spec jsonb, artifact_sha256 text, attempt integer, request_id text, viewer boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE chosen bigint;
BEGIN
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
    WHERE j.id IN (
        SELECT s.id FROM public.instance_jobs s JOIN public.instances i ON i.id=s.instance
        WHERE s.outcome IS NULL AND s.kind='apply'
          AND (s.lease_until IS NULL OR s.lease_until<clock_timestamp())
          AND (s.generation<i.desired_generation OR i.state IN ('deleting','deleted'))
        FOR UPDATE OF s SKIP LOCKED);
    SELECT j.id INTO chosen
    FROM public.instance_jobs j
    JOIN public.instances i ON i.id=j.instance
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    JOIN public.organizations o ON o.id=i.organization AND o.archived_at IS NULL
    WHERE j.outcome IS NULL AND j.due_at<=clock_timestamp()
      AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp())
      AND j.generation=i.desired_generation
      AND CASE WHEN j.kind='delete' THEN i.state='deleting' AND i.delete_after<=clock_timestamp()
          ELSE i.state NOT IN ('deleting','deleted') END
      AND public.instance_bound(i.project,i.organization)
      AND r.spec->'target'->>'runner'=ANY($1)
      AND NOT EXISTS (SELECT 1 FROM public.instance_jobs other WHERE other.instance=j.instance
          AND other.id<>j.id AND other.outcome IS NULL AND other.lease_until>=clock_timestamp())
      AND (j.kind<>'delete' OR NOT EXISTS (SELECT 1 FROM public.instance_jobs a WHERE a.instance=j.instance
          AND a.kind='apply' AND a.lease_until>clock_timestamp()-interval '10 minutes'))
    ORDER BY j.due_at,j.id LIMIT 1
    FOR UPDATE OF j,i SKIP LOCKED;
    IF chosen IS NULL THEN RETURN; END IF;
    UPDATE public.instance_jobs j SET attempt=j.attempt+1,lease_until=clock_timestamp()+interval '90 seconds'
        WHERE j.id=chosen;
    RETURN QUERY SELECT j.id,j.kind,i.id,i.organization,f.slug,i.revision,j.generation,i.slug,i.address,
        r.spec,v.specification->>'sha256',j.attempt,j.request_id,
        NOT f.saas_mode AND public.offering_spec_has_viewer(r.spec)
    FROM public.instance_jobs j JOIN public.instances i ON i.id=j.instance
    JOIN public.offerings f ON f.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    LEFT JOIN public.saas_plan_versions v ON v.pin=r.plan
    WHERE j.id=chosen;
END $function$;

CREATE OR REPLACE FUNCTION public.claim_saas(pin text)
 RETURNS TABLE(org bigint, workspace_id bigint, project_id bigint, correlation text, generation integer)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH candidate AS (
        SELECT s.organization, r.workspace, r.project
        FROM public.saas_installations s
        JOIN public.organization_onboardings r USING (organization)
        JOIN public.organizations o ON o.id=s.organization
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
        JOIN public.projects p ON p.id=r.project AND p.workspace=w.workspace
        WHERE o.archived_at IS NULL AND s.plan=pin AND s.state IN ('queued','running')
          AND s.due_at<=clock_timestamp()
        ORDER BY s.due_at,s.organization LIMIT 1 FOR UPDATE OF s SKIP LOCKED
    ), claimed AS (
        UPDATE public.saas_installations s SET state='running', attempt=s.attempt+1,
            due_at=clock_timestamp()+interval '90 seconds'
        FROM candidate c WHERE s.organization=c.organization
        RETURNING s.organization,c.workspace,c.project,s.request_id,s.attempt
    ), logged AS (
        INSERT INTO public.saas_audit(organization,attempt,state,request_id)
        SELECT organization,attempt,'running',request_id FROM claimed
    )
    SELECT * FROM claimed
$function$;

CREATE OR REPLACE FUNCTION public.clear_removed_member_project_iam()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_OP='DELETE' OR NEW.revoked_at IS NOT NULL THEN
        DELETE FROM public.project_roles g USING public.projects p
        WHERE g.project=p.id AND p.workspace=OLD.workspace AND g.principal=OLD.principal AND g.customer_managed;
    END IF;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.cloud_project_archived(project_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.projects p WHERE p.id=$1 AND public.cloud_workspace_archived(p.workspace)
    );
$function$;

CREATE OR REPLACE FUNCTION public.cloud_workspace_archived(workspace_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_ownership w
        JOIN public.organizations o ON o.id=w.organization
        WHERE w.workspace=$1 AND o.archived_at IS NOT NULL
    );
$function$;

CREATE OR REPLACE FUNCTION public.create_cloud_organization(org_id bigint, org_name text, org_slug text, owner_email text, correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE actor_id bigint := public.workspace_account_principal();
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    PERFORM public.lock_slug($3);
    IF public.customer_slug_held($3) THEN RETURN 0; END IF;
    INSERT INTO public.organizations(id,name,slug) VALUES ($1,$2,$3)
        ON CONFLICT(slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    INSERT INTO public.organization_memberships(organization,principal,email,role) VALUES($1,actor_id,$4,'owner');
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,actor_id,'organization.created',$5);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_instance(instance_id bigint, org bigint, offering_id bigint, offering_revision integer, instance_slug text, new_values jsonb, fields text[], key_ids text[], nonces bytea[], ciphertexts bytea[], origins text[], correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    caller bigint := public.workspace_account_principal();
    caller_role text;
    project_id bigint := nullif(current_setting('cloud.project',true),'')::bigint;
    spec jsonb;
    active integer;
BEGIN
    PERFORM 1 FROM public.organizations o WHERE o.id=$2 AND o.archived_at IS NULL FOR SHARE;
    IF NOT FOUND OR caller IS NULL THEN RETURN NULL; END IF;
    -- instance_bound, locked: a concurrent project or workspace transfer waits
    -- for this insert (and then meets block_transfer_with_instances) or wins first.
    PERFORM 1 FROM public.projects p JOIN public.workspace_ownership w ON w.workspace=p.workspace
        WHERE p.id=project_id AND w.organization=$2 FOR SHARE OF p,w;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role($2);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    SELECT r.spec,o.active_revision INTO spec,active FROM public.offerings o
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.id=$3 AND o.visibility='catalog' AND r.approved_at IS NOT NULL FOR SHARE OF o;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF active IS DISTINCT FROM $4 THEN RETURN -4; END IF;
    IF public.instance_edit_allowed(spec,caller_role,$6,$7,$11) IS NOT TRUE
        OR EXISTS (SELECT 1 FROM unnest($11) o WHERE coalesce(o NOT IN ('set','generate'),true)) THEN
        RETURN -2;
    END IF;
    IF NOT public.instance_slug_allowed($5) THEN RETURN 0; END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES ($1,$2,project_id,$3,$4,$5,'provisioning',$5||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    PERFORM public.write_instance_entries($1,1,$6,$7,$8,$9,$10,$11,caller,$12);
    PERFORM public.enqueue_instance_job($1,'apply',1,caller,$12);
    RETURN 1;
END $function$;

CREATE OR REPLACE FUNCTION public.create_owned_workspace(org_id bigint, workspace_id bigint, workspace_name text, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE actor_id bigint := public.workspace_account_principal();
DECLARE caller_role text;
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    IF $1 IS NOT NULL THEN
        caller_role := coalesce(public.lock_cloud_organization($1),'');
        IF caller_role NOT IN ('owner','admin') THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO public.workspaces(id) VALUES ($2);
    INSERT INTO public.workspace_ownership(workspace,name,account,organization)
        VALUES ($2,$3,CASE WHEN $1 IS NULL THEN actor_id END,$1);
    INSERT INTO public.workspace_memberships(workspace,principal,role,joined_at)
        VALUES ($2,actor_id,'owner',clock_timestamp());
    INSERT INTO public.organization_audit(organization,workspace,actor,action,request_id)
        VALUES($1,$2,actor_id,'workspace.created',$4);
    RETURN $2;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_workspace_project(workspace_id bigint, project_id bigint, project_name text, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    INSERT INTO public.projects (id,workspace,name,quota,account_managed) VALUES ($2,$1,$3,1,true);
    INSERT INTO public.audit(project,actor,action,request_id)
        VALUES($2,public.workspace_account_principal(),'project.created',$4);
    RETURN $2;
END;
$function$;

CREATE OR REPLACE FUNCTION public.customer_cleanup_blocker(inv customer_invitations, instance_name text, canonical_issuer text)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE
        WHEN (inv.provider_instance,inv.issuer) IS DISTINCT FROM ($2,public.customer_issuer($3)) THEN 'provider_changed'
        WHEN inv.conflict_external_id IS NOT NULL THEN 'linked_elsewhere'
        WHEN inv.inviting_since>clock_timestamp()-interval '2 minutes' THEN 'provider_call_running'
        WHEN inv.external_id IS NULL THEN 'provider_id_unknown'
        WHEN EXISTS (SELECT 1 FROM public.identity_organization_links l
                JOIN public.organizations o ON o.id=l.organization
                WHERE l.issuer=inv.issuer AND l.external_id=inv.external_id AND l.state='linked'
                  AND o.archived_at IS NULL AND l.organization IS DISTINCT FROM inv.organization)
            THEN 'linked_elsewhere'
    END;
$function$;

CREATE OR REPLACE FUNCTION public.customer_invitation()
 RETURNS TABLE(invitation_name text, invitation_slug text, invitation_state text, org bigint, project_id bigint, provisioning text, caller_role text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT c.name,c.slug,c.state,c.organization,r.project,
        CASE WHEN c.state='started' THEN public.onboarding_saas_state(c.organization) END,m.role
    FROM public.customer_invitations c
    LEFT JOIN public.organization_onboardings r ON r.organization=c.organization
    LEFT JOIN public.organizations o ON o.id=c.organization
    LEFT JOIN public.organization_memberships m
        ON m.organization=c.organization AND m.principal=public.customer_principal()
    WHERE c.issuer=current_setting('cloud.issuer',true)
      AND c.subject=current_setting('cloud.subject',true)
      AND ((c.state='invited' AND c.expires_at>clock_timestamp())
        OR (c.state IN ('joined','started') AND o.archived_at IS NULL AND m.role IS NOT NULL));
$function$;

CREATE OR REPLACE FUNCTION public.detach_identity_organization_binding(org_id bigint, expected bigint, instance_name text, canonical_issuer text, correlation text, actor_issuer text, actor_subject text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE link public.identity_organization_links%ROWTYPE;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    PERFORM 1 FROM public.organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN RETURN 'stale'; END IF;
    IF link.state IS NULL OR link.state='detached' THEN RETURN 'detached'; END IF;
    IF link.state<>'linked' OR link.provider_instance<>$3 OR link.issuer<>$4 THEN RETURN 'conflict'; END IF;
    UPDATE public.identity_organization_links l
        SET state='detached',external_id=NULL,external_name=NULL,revision=l.revision+1,request_id=$5
        WHERE l.organization=$1;
    INSERT INTO public.identity_organization_link_audit
        (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
        VALUES ($5,$1,$3,$4,$6,$7,'detach','applied',link.external_id,clock_timestamp());
    RETURN 'detached';
END;
$function$;

CREATE OR REPLACE FUNCTION public.due_saas_plan(runners text[])
 RETURNS TABLE(pin text, spec jsonb, bundle bytea)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT v.pin,v.specification,v.artifact FROM public.saas_installations s
    JOIN public.saas_plan_versions v ON v.pin=s.plan
    JOIN public.organization_onboardings r USING (organization)
    JOIN public.organizations o ON o.id=r.organization AND o.archived_at IS NULL
    JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
    JOIN public.projects p ON p.id=r.project AND p.workspace=w.workspace
    WHERE s.state IN ('queued','running') AND s.due_at<=clock_timestamp()
      AND coalesce(v.specification->>'runner','default')=ANY(runners)
    ORDER BY s.due_at,s.organization LIMIT 1
$function$;

CREATE OR REPLACE FUNCTION public.ensure_personal_workspace(candidate_principal bigint, candidate_workspace bigint, candidate_project bigint, correlation text)
 RETURNS TABLE(workspace_id bigint, project_id bigint, created boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    identity_issuer text := current_setting('cloud.issuer', true);
    identity_subject text := current_setting('cloud.subject', true);
    account_principal bigint;
    account_kind text;
BEGIN
    IF identity_issuer IS NULL OR identity_issuer = ''
        OR identity_subject IS NULL OR length(identity_subject) NOT BETWEEN 1 AND 256
    THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(3940505264);

    SELECT p.id, p.kind INTO account_principal, account_kind
    FROM public.identities i JOIN public.principals p ON p.id = i.principal
    WHERE i.issuer = identity_issuer AND i.subject = identity_subject;

    IF account_principal IS NULL THEN
        account_principal := candidate_principal;
        INSERT INTO public.principals (id, kind) VALUES (account_principal, 'user');
        INSERT INTO public.identities (issuer, subject, principal)
            VALUES (identity_issuer, identity_subject, account_principal);
    ELSIF account_kind <> 'user' THEN
        RETURN;
    ELSE
        RETURN QUERY SELECT w.workspace, w.default_project, false
            FROM public.personal_workspaces w WHERE w.principal = account_principal;
        IF FOUND THEN RETURN; END IF;
    END IF;

    INSERT INTO public.workspaces (id) VALUES (candidate_workspace);
    INSERT INTO public.projects (id, workspace, quota) VALUES (candidate_project, candidate_workspace, 1);
    INSERT INTO public.workspace_memberships (workspace,principal,role,joined_at)
        VALUES (candidate_workspace,account_principal,'owner',clock_timestamp());
    INSERT INTO public.personal_workspaces VALUES (account_principal, candidate_workspace, candidate_project);
    INSERT INTO public.audit (project, actor, action, request_id)
        VALUES (candidate_project, account_principal, 'iam.personal_workspace.created', correlation);
    RETURN QUERY SELECT candidate_workspace, candidate_project, true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.finish_identity_organization_binding(org_id bigint, correlation text, result text, resolved_id text, resolved_name text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    link public.identity_organization_links%ROWTYPE;
    recorded_outcome text := $3;
    result_status text := $3;
BEGIN
    IF $3 NOT IN ('applied','rejected','unknown') THEN RAISE EXCEPTION 'Invalid organization binding outcome'; END IF;
    PERFORM 1 FROM public.organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1
        AND l.request_id=$2 AND l.state='pending';
    IF NOT FOUND THEN RETURN 'stale'; END IF;
    IF recorded_outcome='applied' THEN
        IF $4 IS NULL OR $5 IS NULL OR (link.operation='link' AND $4<>link.target_id) THEN
            recorded_outcome := 'unknown';
            result_status := 'unknown';
        ELSE
            BEGIN
                UPDATE public.identity_organization_links l
                    SET state='linked',external_id=$4,external_name=$5,
                        revision=l.revision+1,operation=NULL,target_id=NULL
                    WHERE l.organization=$1;
            EXCEPTION WHEN unique_violation THEN
                recorded_outcome := 'rejected';
                result_status := 'conflict';
            END;
        END IF;
    END IF;
    IF recorded_outcome='unknown' THEN
        UPDATE public.identity_organization_links l SET state='unknown',revision=l.revision+1 WHERE l.organization=$1;
    ELSIF recorded_outcome='rejected' THEN
        UPDATE public.identity_organization_links l
            SET state='detached',revision=l.revision+1,operation=NULL,target_id=NULL WHERE l.organization=$1;
    END IF;
    UPDATE public.identity_organization_link_audit a SET outcome=recorded_outcome,finished_at=clock_timestamp(),
        external_id=CASE WHEN recorded_outcome='applied' THEN $4 END WHERE a.request_id=$2;
    RETURN result_status;
END;
$function$;

CREATE OR REPLACE FUNCTION public.finish_saas(org bigint, generation integer, outcome text)
 RETURNS boolean
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH changed AS (
        UPDATE public.saas_installations s SET state=outcome,
            due_at=clock_timestamp()+make_interval(secs=>least(300,5 * least(s.attempt,60)))
        WHERE s.organization=org AND s.attempt=generation AND s.state='running'
          AND s.due_at>clock_timestamp() AND outcome IN ('ready','queued','paused')
          AND EXISTS (
              SELECT 1 FROM public.organization_onboardings r
              JOIN public.organizations o ON o.id=r.organization
              JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
              JOIN public.projects p ON p.id=r.project AND p.workspace=w.workspace
              WHERE r.organization=org AND o.archived_at IS NULL)
        RETURNING s.organization,s.attempt,s.state,s.request_id
    ), logged AS (
        INSERT INTO public.saas_audit(organization,attempt,state,request_id) SELECT * FROM changed
        RETURNING organization
    )
    SELECT EXISTS (SELECT FROM logged)
$function$;

CREATE OR REPLACE FUNCTION public.grant_workload_project(workspace_id bigint, binding_id bigint, project_id bigint, correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE prior public.workload_identity_grants%ROWTYPE;
BEGIN
    IF NOT public.lock_owned_workspace($1) OR NOT EXISTS (
        SELECT 1 FROM public.projects WHERE (workspace,id)=($1,$3)
    ) OR NOT EXISTS (
        SELECT 1 FROM public.workload_identity_bindings b
          JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
          JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
        WHERE (b.workspace,b.id)=($1,$2)
          AND b.disabled_at IS NULL AND s.disabled_at IS NULL AND p.disabled_at IS NULL
    ) THEN RETURN -1; END IF;

    SELECT * INTO prior FROM public.workload_identity_grants WHERE (workspace,binding)=($1,$2);
    IF FOUND THEN
        IF prior.project=$3 AND prior.disabled_at IS NULL THEN RETURN 1; END IF;
        RETURN 0;
    END IF;

    INSERT INTO public.workload_identity_grants (workspace,binding,project) VALUES ($1,$2,$3);
    INSERT INTO public.workload_identity_audit (workspace,actor,resource_kind,resource,action,request_id)
        VALUES ($1,public.workspace_account_principal(),'project-grant',$2,'created',$4);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_authorize_service_account_read(credential_digest bytea, project_id bigint)
 RETURNS TABLE(workspace_id bigint, service_account_id bigint, issuer bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    target_workspace bigint;
BEGIN
    SELECT t.workspace INTO target_workspace FROM public.iam_service_account_tokens t
      WHERE t.digest=$1 AND t.project=$2 AND t.expires_at>clock_timestamp();
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=target_workspace FOR SHARE;
    RETURN QUERY SELECT t.workspace,t.service_account,t.issuer
      FROM public.iam_service_account_tokens t
      JOIN public.iam_service_account_impersonators i
        ON (i.workspace,i.service_account,i.project,i.principal,i.revision)
           =(t.workspace,t.service_account,t.project,t.issuer,t.grant_revision)
      JOIN public.projects p ON (p.workspace,p.id)=(t.workspace,t.project)
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(t.workspace,t.service_account)
      JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(t.workspace,t.issuer)
      WHERE t.digest=$1 AND t.project=$2 AND t.expires_at>clock_timestamp()
        AND t.audience='spitzli.workload.apps' AND t.scope='apps.read'
        AND i.enabled AND i.expires_at>clock_timestamp() AND s.disabled_at IS NULL AND m.revoked_at IS NULL
      FOR SHARE OF p,i,s,m;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_clear_project_delegates()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.iam_project_delegates d WHERE d.project=OLD.id;
    ELSIF TG_TABLE_NAME='workspace_ownership' THEN
        DELETE FROM public.iam_project_delegates d WHERE d.workspace=OLD.workspace;
    ELSE
        DELETE FROM public.iam_project_delegates d WHERE (d.workspace,d.principal)=(OLD.workspace,OLD.principal);
        WITH removed AS (
            DELETE FROM public.iam_bindings b USING public.projects p
            WHERE b.delegated_by=OLD.principal AND b.resource=p.id AND p.workspace=OLD.workspace AND b.scope='projects'
            RETURNING b.resource
        )
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.scope='projects' AND q.effect='allow' AND q.resource IN (SELECT resource FROM removed);
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_clear_transferred_bindings()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',OLD.id));
        DELETE FROM public.iam_bindings b WHERE b.scope='projects' AND b.resource=OLD.id;
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE p.scope='projects' AND p.resource=OLD.id;
    ELSE
        PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('workspaces',OLD.workspace));
        DELETE FROM public.iam_bindings b
            WHERE (b.scope='workspaces' AND b.resource=OLD.workspace)
               OR (b.scope='projects' AND EXISTS (
                   SELECT 1 FROM public.projects p WHERE p.id=b.resource AND p.workspace=OLD.workspace
               ));
        UPDATE public.iam_policies q SET revision=q.revision+1
            WHERE q.workspace=OLD.workspace OR EXISTS (
                SELECT 1 FROM public.projects p WHERE p.id=q.project AND p.workspace=OLD.workspace
            );
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_clear_transferred_extension_permissions()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.project_extension_permissions g WHERE g.project=OLD.id;
    ELSE
        DELETE FROM public.project_extension_permissions g USING public.projects p
            WHERE g.project=p.id AND p.workspace=OLD.workspace;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_clear_transferred_tags()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        DELETE FROM public.iam_project_tags t WHERE t.project=OLD.id;
        UPDATE public.iam_tag_revisions t SET revision=t.revision+1 WHERE t.project=OLD.id;
    ELSE
        DELETE FROM public.iam_project_tags t USING public.projects p
            WHERE t.project=p.id AND p.workspace=OLD.workspace;
        UPDATE public.iam_tag_revisions t SET revision=t.revision+1 FROM public.projects p
            WHERE t.project=p.id AND p.workspace=OLD.workspace;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_custom_role_in_scope(role_scope text, role_resource bigint, target_scope text, target_resource bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT ($1,$2)=($3,$4)
       OR ($1='organizations' AND $3='workspaces' AND EXISTS (
           SELECT 1 FROM public.workspace_ownership w WHERE w.workspace=$4 AND w.organization=$2
       )) OR ($3='projects' AND EXISTS (
           SELECT 1 FROM public.projects p LEFT JOIN public.workspace_ownership w ON w.workspace=p.workspace
           WHERE p.id=$4 AND (('workspaces',p.workspace)=($1,$2) OR ('organizations',w.organization)=($1,$2))
       ));
$function$;

CREATE OR REPLACE FUNCTION public.iam_issue_service_account_token(target_workspace bigint, account_id bigint, project_id bigint, credential_digest bytea, caller_expiry bigint, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    caller bigint := public.workspace_account_principal();
    current_grant public.iam_service_account_impersonators%ROWTYPE;
    expires timestamptz;
BEGIN
    IF caller IS NULL THEN RETURN NULL; END IF;
    -- Serialize membership, service-account state, scoped grants and transfers.
    PERFORM 1 FROM public.workspaces w WHERE w.id=$1 FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.workspace,p.id)=($1,$3) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT i.* INTO current_grant FROM public.iam_service_account_impersonators i
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(i.workspace,i.service_account)
      JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(i.workspace,i.principal)
      WHERE (i.workspace,i.service_account,i.project,i.principal)=($1,$2,$3,caller)
        AND i.enabled AND i.expires_at>clock_timestamp() AND s.disabled_at IS NULL AND m.revoked_at IS NULL
      FOR SHARE OF i,s,m;
    IF NOT FOUND THEN RETURN NULL; END IF;
    expires := LEAST(current_grant.expires_at,to_timestamp($5),clock_timestamp()+interval '2 minutes');
    IF expires<=clock_timestamp()+interval '1 second' THEN RETURN NULL; END IF;
    -- The workspace lock bounds concurrent issuance across API replicas.
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('service-account-issuance',$1));
    DELETE FROM public.iam_service_account_tokens t WHERE t.workspace=$1 AND t.expires_at<=clock_timestamp();
    IF (SELECT count(*) FROM public.iam_service_account_tokens t WHERE t.workspace=$1)>=128 THEN
        RETURN 0;
    END IF;
    INSERT INTO public.iam_service_account_tokens
        (digest,workspace,service_account,project,issuer,grant_revision,expires_at,audience,scope)
        VALUES($4,$1,$2,$3,caller,current_grant.revision,expires,'spitzli.workload.apps','apps.read');
    INSERT INTO public.iam_impersonation_audit(workspace,service_account,project,actor,issuer,event,grant_revision,request_id)
        VALUES ($1,$2,$3,caller,caller,'issued',current_grant.revision,$6);
    RETURN floor(extract(epoch FROM expires-clock_timestamp()))::bigint;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_list_projects_unarchived(after_id bigint)
 RETURNS TABLE(id bigint, name text, icon text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
        SELECT p.id FROM targets t JOIN public.projects p ON p.workspace=t.resource
        WHERE t.scope='workspaces' AND p.id>$1
            AND public.iam_tag_matches(p.id,'allow',t.tag_key,t.tag_value)
        UNION
        SELECT p.id FROM targets t JOIN public.organizations o ON o.id=t.resource AND o.archived_at IS NULL
        JOIN public.workspace_ownership w ON w.organization=o.id
        JOIN public.projects p ON p.workspace=w.workspace
        WHERE t.scope='organizations' AND p.id>$1
            AND public.iam_tag_matches(p.id,'allow',t.tag_key,t.tag_value)
    )
    SELECT p.id,p.name,p.icon FROM candidates found JOIN public.projects p USING (id)
    LEFT JOIN public.workspace_ownership w ON w.workspace=p.workspace
    LEFT JOIN public.organizations active_org ON active_org.id=w.organization AND active_org.archived_at IS NULL
    CROSS JOIN caller c
    WHERE NOT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=p.workspace AND m.principal=c.id AND m.revoked_at IS NOT NULL
    ) AND NOT EXISTS (
        SELECT 1 FROM public.iam_bindings b JOIN subjects s ON s.id=b.principal
        WHERE b.effect='deny' AND b.permission='apps.read'
          AND (b.scope,b.resource) IN (('projects',p.id),('workspaces',p.workspace),('organizations',active_org.id))
          AND public.iam_tag_matches(p.id,b.effect,b.tag_key,b.tag_value)
    )
    ORDER BY p.id LIMIT 51;
$function$;

CREATE OR REPLACE FUNCTION public.iam_policy_admin(target_scope text, target_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE $1
        WHEN 'organizations' THEN EXISTS (
            SELECT 1 FROM public.organizations o
            JOIN public.organization_memberships m ON m.organization=o.id
            WHERE o.id=$2 AND o.archived_at IS NULL AND m.role='owner'
              AND m.principal=public.workspace_account_principal()
        )
        WHEN 'workspaces' THEN public.workspace_is_owner($2)
        WHEN 'projects' THEN EXISTS (
            SELECT 1 FROM public.projects p
            WHERE p.id=$2 AND public.workspace_is_owner(p.workspace)
        )
        ELSE false
    END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_policy_subjects(caller bigint)
 RETURNS TABLE(id bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT $1 WHERE $1 IS NOT NULL
    UNION ALL
    SELECT g.id FROM public.iam_group_members m JOIN public.iam_groups g ON g.id=m.group_id
    JOIN public.organization_memberships o ON o.organization=g.organization AND o.principal=m.principal
    JOIN public.organizations c ON c.id=g.organization AND c.archived_at IS NULL
    WHERE m.principal=$1;
$function$;

CREATE OR REPLACE FUNCTION public.iam_project_ancestry(project_id bigint, caller bigint)
 RETURNS TABLE(project bigint, workspace bigint, organization bigint)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT p.id, p.workspace, o.organization
    FROM public.projects p LEFT JOIN public.workspace_ownership o ON o.workspace=p.workspace
    WHERE p.id=$1 AND p.id::text=current_setting('cloud.project',true)
      AND $2=NULLIF(current_setting('cloud.principal',true),'')::bigint;
$function$;

CREATE OR REPLACE FUNCTION public.iam_read_delegated_project_policy(project_id bigint)
 RETURNS TABLE(revision bigint, bindings jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT COALESCE(q.revision,0),COALESCE((
        SELECT jsonb_agg(jsonb_build_object('principal',b.principal::text,'grant',b.role,'expiresAt',b.expires_at) ORDER BY b.ordinal)
        FROM public.iam_bindings b WHERE b.scope='projects' AND b.resource=$1 AND b.effect='allow' AND b.delegated_by=d.principal
    ),'[]'::jsonb)
    FROM public.iam_project_delegates d JOIN public.projects p ON (p.id,p.workspace)=(d.project,d.workspace)
    JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(d.workspace,d.principal)
    LEFT JOIN public.iam_policies q ON (q.scope,q.resource,q.effect)=('projects',p.id,'allow')
    WHERE d.project=$1 AND d.principal=public.workspace_account_principal() AND m.revoked_at IS NULL
      AND d.expires_at>extract(epoch FROM statement_timestamp());
$function$;

CREATE OR REPLACE FUNCTION public.iam_revoke_removed_member()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF TG_TABLE_NAME='organization_memberships' THEN
        WITH scope_set AS (
            SELECT 'organizations' AS scope,OLD.organization AS resource
            UNION ALL
            SELECT 'workspaces',w.workspace FROM public.workspace_ownership w WHERE w.organization=OLD.organization
            UNION ALL
            SELECT 'projects',p.id FROM public.projects p
            JOIN public.workspace_ownership w ON w.workspace=p.workspace
            WHERE w.organization=OLD.organization
        ), removed AS (
            DELETE FROM public.iam_bindings b USING scope_set s
            WHERE (b.scope,b.resource)=(s.scope,s.resource) AND b.effect='allow' AND b.principal=OLD.principal
            RETURNING b.scope,b.resource
        )
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r);
        RETURN OLD;
    END IF;

    WITH scope_set AS (
        SELECT 'workspaces' AS scope,OLD.workspace AS resource
        UNION ALL
        SELECT 'projects',p.id FROM public.projects p WHERE p.workspace=OLD.workspace
    ), removed AS (
        DELETE FROM public.iam_bindings b USING scope_set s
        WHERE (b.scope,b.resource)=(s.scope,s.resource) AND b.effect='allow' AND b.principal=OLD.principal
        RETURNING b.scope,b.resource
    )
    UPDATE public.iam_policies q SET revision=q.revision+1
    WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r);
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_set_policy(target_scope text, target_id bigint, policy_effect text, expected bigint, replacement jsonb, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    parent_workspace bigint;
    parent_organization bigint;
    current_organization bigint;
    current_revision bigint;
    previous jsonb;
BEGIN
    IF $3 NOT IN ('allow','deny') OR NOT public.iam_policy_admin($1,$2) THEN RETURN NULL; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'IAM policy writes require read committed isolation';
    END IF;

    IF $1='organizations' THEN
        PERFORM 1 FROM public.organizations o WHERE o.id=$2 FOR UPDATE;
    ELSE
        IF $1='projects' THEN
            SELECT p.workspace INTO parent_workspace FROM public.projects p WHERE p.id=$2;
        ELSE
            parent_workspace := $2;
        END IF;
        SELECT o.organization INTO parent_organization
          FROM public.workspace_ownership o WHERE o.workspace=parent_workspace;
        IF parent_organization IS NOT NULL THEN
            PERFORM 1 FROM public.organizations o WHERE o.id=parent_organization FOR UPDATE;
        END IF;
        PERFORM 1 FROM public.workspaces w WHERE w.id=parent_workspace FOR UPDATE;
        IF NOT FOUND THEN RETURN NULL; END IF;
        SELECT o.organization INTO current_organization
          FROM public.workspace_ownership o WHERE o.workspace=parent_workspace;
        IF current_organization IS DISTINCT FROM parent_organization THEN RETURN NULL; END IF;
        IF $1='projects' THEN
            PERFORM 1 FROM public.projects p WHERE p.id=$2 AND p.workspace=parent_workspace FOR UPDATE;
            IF NOT FOUND THEN RETURN NULL; END IF;
        END IF;
    END IF;
    IF NOT public.iam_policy_admin($1,$2) THEN RETURN NULL; END IF;

    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key($1,$2));
    SELECT p.revision INTO current_revision
      FROM public.iam_policies p WHERE (p.scope,p.resource,p.effect)=($1,$2,$3) FOR UPDATE;
    current_revision := COALESCE(current_revision,0);
    IF current_revision<>$4 THEN RETURN -1; END IF;

    IF jsonb_typeof($5)<>'array' OR jsonb_array_length($5)>64 OR EXISTS (
        SELECT 1 FROM jsonb_to_recordset($5) AS b(principal text,"grant" text,"expiresAt" bigint)
        WHERE b.principal IS NULL OR b.principal !~ '^[1-9][0-9]{0,18}$'
          OR length(b.principal)=19 AND b.principal>'9223372036854775807'
          OR NOT EXISTS (SELECT 1 FROM public.principals p WHERE p.id::text=b.principal)
          OR ($3='allow' AND (
                b."grant" IS NULL OR b."expiresAt" NOT BETWEEN 1 AND 253402300799 OR
                NOT EXISTS (SELECT 1 FROM public.iam_roles r
                    WHERE r.id=b."grant" AND r.id<>'owner'
                      AND (r.scope='workspace' OR ($1='projects' AND r.scope='project')))
            ))
          OR ($3='deny' AND (
                b."expiresAt" IS NOT NULL OR NOT EXISTS (
                    SELECT 1 FROM public.iam_permissions a WHERE a.id=b."grant" AND a.kind='workspace'
                )
            ))
    ) THEN RETURN -2; END IF;

    previous := public.iam_policy_json($1,$2,$3);
    IF previous=$5 THEN RETURN current_revision; END IF;
    current_revision := current_revision+1;
    INSERT INTO public.iam_policies (scope,resource,effect,revision)
        VALUES ($1,$2,$3,current_revision)
        ON CONFLICT (scope,resource,effect) DO UPDATE SET revision=EXCLUDED.revision;
    DELETE FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=($1,$2,$3);
    INSERT INTO public.iam_bindings (scope,resource,effect,ordinal,principal,role,permission,expires_at)
        SELECT $1,$2,$3,ordinal,(entry->>'principal')::bigint,
            CASE WHEN $3='allow' THEN entry->>'grant' END,
            CASE WHEN $3='deny' THEN entry->>'grant' END,
            (entry->>'expiresAt')::bigint
        FROM jsonb_array_elements($5) WITH ORDINALITY AS b(entry,ordinal);
    INSERT INTO public.iam_policy_audit (scope,resource,effect,actor,request_id,revision,previous,bindings)
        VALUES ($1,$2,$3,public.workspace_account_principal(),$6,current_revision,previous,$5);
    RETURN current_revision;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_set_project_delegate(project_id bigint, delegate_id bigint, expiry bigint, correlation text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    caller bigint := public.workspace_account_principal();
    workspace_id bigint;
    prior jsonb;
    policy_revision bigint;
BEGIN
    SELECT p.workspace INTO workspace_id FROM public.projects p WHERE p.id=$1;
    IF caller IS NULL OR workspace_id IS NULL OR NOT public.lock_owned_workspace(workspace_id) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.id,p.workspace)=($1,workspace_id) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',$1));

    IF $3 IS NOT NULL THEN
        IF $2=caller OR $3<=extract(epoch FROM statement_timestamp()) OR $3>253402300799 THEN RETURN false; END IF;
        PERFORM 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=(workspace_id,$2) AND m.revoked_at IS NULL AND p.kind='user' FOR SHARE OF m;
        IF NOT FOUND THEN RETURN NULL; END IF;
        INSERT INTO public.iam_project_delegates(project,workspace,principal,expires_at)
            VALUES($1,workspace_id,$2,$3)
            ON CONFLICT(project,principal) DO UPDATE SET workspace=EXCLUDED.workspace,expires_at=EXCLUDED.expires_at;
    ELSE
        DELETE FROM public.iam_project_delegates d WHERE (d.project,d.principal)=($1,$2);
        IF NOT FOUND THEN RETURN true; END IF;
    END IF;
    prior:=public.iam_policy_json('projects',$1,'allow');
    DELETE FROM public.iam_bindings b
        WHERE b.scope='projects' AND b.resource=$1 AND b.delegated_by=$2 AND ($3 IS NULL OR b.expires_at>$3);
    IF FOUND THEN
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE (p.scope,p.resource,p.effect)=('projects',$1,'allow') RETURNING p.revision INTO policy_revision;
        INSERT INTO public.iam_policy_audit(scope,resource,effect,actor,request_id,revision,previous,bindings)
            VALUES('projects',$1,'allow',caller,$4,policy_revision,prior,public.iam_policy_json('projects',$1,'allow'));
    END IF;
    INSERT INTO public.iam_project_delegate_audit(project,actor,principal,expires_at,request_id)
        VALUES($1,caller,$2,$3,$4);
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_set_service_account_impersonator(target_workspace bigint, account_id bigint, project_id bigint, issuer_id bigint, expiry bigint, next_enabled boolean, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    caller bigint := public.workspace_account_principal();
    next_revision bigint;
BEGIN
    IF caller IS NULL OR NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.projects p WHERE (p.workspace,p.id)=($1,$3) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.workload_service_accounts s
        WHERE (s.workspace,s.id)=($1,$2) AND ($6 IS FALSE OR s.disabled_at IS NULL) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;

    IF $6 THEN
        IF $5<=extract(epoch FROM statement_timestamp()) OR $5>253402300799 THEN RETURN -1; END IF;
        IF NOT EXISTS (
            SELECT 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=($1,$4) AND m.revoked_at IS NULL AND p.kind='user'
        ) THEN RETURN NULL; END IF;
        INSERT INTO public.iam_service_account_impersonators (workspace,service_account,project,principal,expires_at,enabled)
            VALUES ($1,$2,$3,$4,to_timestamp($5),true)
            ON CONFLICT (workspace,service_account,project,principal) DO UPDATE
                SET expires_at=EXCLUDED.expires_at,enabled=true,revision=iam_service_account_impersonators.revision+1
            RETURNING revision INTO next_revision;
    ELSE
        UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
            WHERE (i.workspace,i.service_account,i.project,i.principal)=($1,$2,$3,$4) AND i.enabled
            RETURNING i.revision INTO next_revision;
        IF NOT FOUND THEN RETURN 0; END IF;
    END IF;
    INSERT INTO public.iam_impersonation_audit(workspace,service_account,project,actor,issuer,event,grant_revision,request_id)
        VALUES ($1,$2,$3,caller,$4,CASE WHEN $6 THEN 'granted' ELSE 'revoked' END,next_revision,$7);
    RETURN next_revision;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_verify_group_binding()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
        JOIN public.workspace_ownership w ON w.workspace=p.workspace WHERE p.id=NEW.resource;
    END IF;
    IF resource_org IS DISTINCT FROM group_org THEN
        RAISE EXCEPTION 'IAM group is outside the resource organization'
            USING ERRCODE='check_violation', CONSTRAINT='iam_binding_group_scope';
    END IF;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.iam_visible_policy_ancestors(target_scope text, target_id bigint)
 RETURNS TABLE(scope text, resource bigint, effect text, revision bigint, bindings jsonb)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    WITH target_workspace AS (
        SELECT id FROM public.workspaces WHERE $1='workspaces' AND id=$2
        UNION ALL
        SELECT workspace FROM public.projects WHERE $1='projects' AND id=$2
    ), parents AS (
        SELECT 'workspaces'::text AS scope,id AS resource FROM target_workspace WHERE $1='projects'
        UNION ALL
        SELECT 'organizations',o.id FROM target_workspace t
        JOIN public.workspace_ownership w ON w.workspace=t.id
        JOIN public.organizations o ON o.id=w.organization AND o.archived_at IS NULL
    )
    SELECT p.scope,p.resource,p.effect,p.revision,public.iam_policy_json(p.scope,p.resource,p.effect)
    FROM parents a JOIN public.iam_policies p USING (scope,resource)
    WHERE public.iam_policy_admin($1,$2) AND public.iam_policy_admin(p.scope,p.resource)
    ORDER BY p.scope,p.resource,p.effect;
$function$;

CREATE OR REPLACE FUNCTION public.iam_write_delegated_project_binding(project_id bigint, recipient bigint, role_id text, expiry bigint, remove_binding boolean, expected bigint, correlation text)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    caller bigint := public.workspace_account_principal();
    workspace_id bigint;
    delegate_expiry bigint;
    current_revision bigint;
    prior jsonb;
BEGIN
    IF caller IS NULL THEN RETURN NULL; END IF;
    SELECT d.workspace INTO workspace_id FROM public.iam_project_delegates d WHERE (d.project,d.principal)=($1,caller);
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=workspace_id FOR UPDATE;
    PERFORM 1 FROM public.projects p WHERE (p.id,p.workspace)=($1,workspace_id) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',$1));
    SELECT d.expires_at INTO delegate_expiry FROM public.iam_project_delegates d
        JOIN public.workspace_memberships m ON (m.workspace,m.principal)=(d.workspace,d.principal)
        WHERE (d.project,d.workspace,d.principal)=($1,workspace_id,caller)
          AND m.revoked_at IS NULL AND d.expires_at>extract(epoch FROM clock_timestamp());
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF $2=caller OR $3 NOT IN ('project.reader','project.deployer') THEN RETURN -2; END IF;
    SELECT COALESCE(p.revision,0) INTO current_revision
        FROM (SELECT 1) anchor LEFT JOIN public.iam_policies p
        ON (p.scope,p.resource,p.effect)=('projects',$1,'allow');
    IF current_revision<>$6 THEN RETURN -1; END IF;
    prior:=public.iam_policy_json('projects',$1,'allow');

    IF $5 THEN
        DELETE FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect,b.principal,b.role,b.delegated_by)
            =('projects',$1,'allow',$2,$3,caller);
        IF NOT FOUND THEN RETURN current_revision; END IF;
        UPDATE public.iam_policies p SET revision=p.revision+1
            WHERE (p.scope,p.resource,p.effect)=('projects',$1,'allow') RETURNING p.revision INTO current_revision;
    ELSE
        IF $4 IS NULL OR $4<=extract(epoch FROM clock_timestamp()) OR $4>delegate_expiry THEN RETURN -2; END IF;
        PERFORM 1 FROM public.workspace_memberships m JOIN public.principals p ON p.id=m.principal
            WHERE (m.workspace,m.principal)=(workspace_id,$2) AND m.revoked_at IS NULL AND p.kind='user' FOR SHARE OF m;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.iam_bindings b WHERE
            (b.scope,b.resource,b.effect,b.principal,b.role,b.delegated_by)=('projects',$1,'allow',$2,$3,caller))
            AND jsonb_array_length(prior)>=64 THEN RETURN -2; END IF;
        INSERT INTO public.iam_policies (scope,resource,effect,revision)
            VALUES ('projects',$1,'allow',1)
            ON CONFLICT (scope,resource,effect) DO UPDATE SET revision=iam_policies.revision+1
            RETURNING revision INTO current_revision;
        INSERT INTO public.iam_bindings (scope,resource,effect,ordinal,principal,role,expires_at,delegated_by)
        SELECT 'projects',$1,'allow',COALESCE(max(b.ordinal),0)+1,$2,$3,$4,caller
            FROM public.iam_bindings b WHERE (b.scope,b.resource,b.effect)=('projects',$1,'allow')
        ON CONFLICT (resource,principal,role,delegated_by) WHERE delegated_by IS NOT NULL
            DO UPDATE SET expires_at=EXCLUDED.expires_at;
    END IF;

    INSERT INTO public.iam_policy_audit(scope,resource,effect,actor,request_id,revision,previous,bindings)
        VALUES('projects',$1,'allow',caller,$7,current_revision,prior,public.iam_policy_json('projects',$1,'allow'));
    RETURN current_revision;
END;
$function$;

CREATE OR REPLACE FUNCTION public.instance_bound(project_id bigint, org bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (SELECT 1 FROM public.projects p
        JOIN public.workspace_ownership w ON w.workspace=p.workspace
        WHERE p.id=$1 AND w.organization=$2);
$function$;

CREATE OR REPLACE FUNCTION public.instance_caller_role(org bigint)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT m.role FROM public.organization_memberships m
    JOIN public.organizations o ON o.id=m.organization AND o.archived_at IS NULL
    WHERE m.organization=$1 AND m.principal=public.workspace_account_principal();
$function$;

CREATE OR REPLACE FUNCTION public.instance_locked_role(org bigint)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE caller_role text;
BEGIN
    SELECT m.role INTO caller_role FROM public.organization_memberships m
        JOIN public.organizations o ON o.id=m.organization AND o.archived_at IS NULL
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal()
        FOR SHARE OF m;
    RETURN caller_role;
END $function$;

CREATE OR REPLACE FUNCTION public.instance_viewer_enabled(instance_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (SELECT 1 FROM public.instances i
        JOIN public.offerings o ON o.id=i.offering
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
        JOIN public.organizations c ON c.id=i.organization AND c.archived_at IS NULL
        WHERE i.id=$1 AND NOT o.saas_mode AND public.offering_spec_has_viewer(r.spec)
          AND i.state IN ('ready','reconciling') AND public.instance_bound(i.project,i.organization));
$function$;

CREATE OR REPLACE FUNCTION public.issue_workload_token(workspace_id bigint, provider_id bigint, binding_id bigint, verified_audience text, verified_owner text, verified_repo text, verified_subject text, assertion_expiry bigint, assertion_digest bytea, assertion_id_digest bytea, token_digest bytea, correlation text)
 RETURNS TABLE(project_id bigint, lifetime bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    PERFORM id FROM public.workspaces WHERE id=$1 FOR UPDATE;
    IF NOT FOUND OR public.cloud_workspace_archived($1) THEN RETURN; END IF;
    RETURN QUERY SELECT * FROM public.issue_workload_token_unarchived($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12);
END;
$function$;

CREATE OR REPLACE FUNCTION public.issue_workload_token_unarchived(workspace_id bigint, provider_id bigint, binding_id bigint, verified_audience text, verified_owner text, verified_repo text, verified_subject text, assertion_expiry bigint, assertion_digest bytea, assertion_id_digest bytea, token_digest bytea, correlation text)
 RETURNS TABLE(project_id bigint, lifetime bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    account bigint;
    target bigint;
    assertion_end timestamptz;
    token_end timestamptz;
BEGIN
    PERFORM id FROM public.workspaces WHERE id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;

    SELECT s.id,g.project INTO account,target FROM public.workload_identity_bindings b
      JOIN public.workload_identity_providers p ON (p.workspace,p.id)=(b.workspace,b.provider)
      JOIN public.workload_service_accounts s ON (s.workspace,s.id)=(b.workspace,b.service_account)
      JOIN public.workload_identity_grants g ON (g.workspace,g.binding)=(b.workspace,b.id)
    WHERE (b.workspace,b.provider,b.id,p.audience)=($1,$2,$3,$4)
      AND (b.repository_owner_id,b.repository_id,b.subject)=($5,$6,$7)
      AND b.disabled_at IS NULL AND p.disabled_at IS NULL AND s.disabled_at IS NULL AND g.disabled_at IS NULL;
    IF NOT FOUND THEN RETURN; END IF;

    assertion_end := to_timestamp($8);
    IF assertion_end <= clock_timestamp()+interval '1 second'
        OR assertion_end > clock_timestamp()+interval '10 minutes' THEN RETURN; END IF;
    token_end := least(assertion_end,clock_timestamp()+interval '2 minutes');

    IF EXISTS (SELECT 1 FROM public.workload_identity_tokens t
        WHERE (t.assertion_hash=$9 OR t.assertion_id_hash=$10)
          AND t.assertion_expires_at>clock_timestamp()) THEN RETURN; END IF;
    IF (SELECT count(*) FROM public.workload_identity_tokens t
        WHERE t.workspace=$1 AND t.assertion_expires_at>clock_timestamp()) >= 128 THEN
        RAISE EXCEPTION 'workload token exchange is at capacity' USING ERRCODE='53400';
    END IF;
    DELETE FROM public.workload_identity_tokens WHERE token_hash IN (
        SELECT t.token_hash FROM public.workload_identity_tokens t
        WHERE t.assertion_expires_at<=clock_timestamp()
        ORDER BY t.assertion_expires_at LIMIT 32 FOR UPDATE SKIP LOCKED
    );
    INSERT INTO public.workload_identity_tokens
        (token_hash,assertion_hash,assertion_id_hash,workspace,binding,expires_at,assertion_expires_at)
        VALUES ($11,$9,$10,$1,$3,token_end,assertion_end) ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN; END IF;
    INSERT INTO public.workload_exchange_audit (workspace,binding,service_account,project,request_id)
        VALUES ($1,$3,account,target,$12);
    RETURN QUERY SELECT target,floor(extract(epoch FROM token_end-clock_timestamp()))::bigint;
END;
$function$;

CREATE OR REPLACE FUNCTION public.list_cloud_organizations(organization_id bigint, after_id bigint)
 RETURNS TABLE(id bigint, name text, slug text, role text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT o.id,o.name,o.slug,m.role
    FROM public.organization_memberships m JOIN public.organizations o ON o.id=m.organization
    WHERE m.principal=public.workspace_account_principal() AND o.archived_at IS NULL
      AND ($1 IS NULL OR o.id=$1) AND o.id>$2
    ORDER BY o.id LIMIT 51;
$function$;

CREATE OR REPLACE FUNCTION public.list_organization_invitations(org_id bigint, after_id bigint)
 RETURNS TABLE(id bigint, email text, role text, expires_at bigint, status text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT i.id,i.email,i.role,extract(epoch FROM i.expires_at)::bigint,
           CASE WHEN i.accepted_by IS NOT NULL THEN 'accepted' WHEN i.closed_at IS NOT NULL THEN 'revoked'
                WHEN i.expires_at<=clock_timestamp() THEN 'expired' ELSE 'pending' END
    FROM public.organization_invitations i JOIN public.organizations o ON o.id=i.organization
    JOIN public.organization_memberships m ON m.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=public.workspace_account_principal()
      AND (m.role='owner' OR (m.role='admin' AND i.role='member')) AND i.id>$2
    ORDER BY i.id LIMIT 51;
$function$;

CREATE OR REPLACE FUNCTION public.list_organization_members(org_id bigint, after_id bigint)
 RETURNS TABLE(principal bigint, email text, role text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT m.principal,CASE WHEN caller.role IN ('owner','admin') OR caller.principal=m.principal
                            THEN m.email END,m.role FROM public.organization_memberships m
    JOIN public.organizations o ON o.id=m.organization
    JOIN public.organization_memberships caller ON caller.organization=o.id
         AND caller.principal=public.workspace_account_principal()
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal>$2
    ORDER BY m.principal LIMIT 51;
$function$;

CREATE OR REPLACE FUNCTION public.list_organization_workspaces(org_id bigint, after_id bigint)
 RETURNS TABLE(id bigint, name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT w.workspace,w.name FROM public.workspace_ownership w
    JOIN public.organizations o ON o.id=w.organization
    JOIN public.organization_memberships m ON m.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=public.workspace_account_principal()
      AND w.workspace>$2 ORDER BY w.workspace LIMIT 51;
$function$;

CREATE OR REPLACE FUNCTION public.list_project_iam_grants(project_id bigint, after_principal bigint)
 RETURNS TABLE(workspace bigint, can_manage_admins boolean, principal bigint, email text, role text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT p.workspace, public.project_iam_authority(p.id)='owner', g.principal, g.email, g.role
    FROM public.projects p
    LEFT JOIN LATERAL (
        SELECT grant_row.principal, m.email, split_part(grant_row.role,'.',2) AS role
        FROM public.project_roles grant_row
        JOIN public.workspace_memberships m ON m.workspace=p.workspace AND m.principal=grant_row.principal
        WHERE grant_row.project=p.id AND grant_row.principal>$2 AND grant_row.customer_managed
          AND m.revoked_at IS NULL
        ORDER BY grant_row.principal LIMIT 51
    ) g ON true
    WHERE p.id=$1 AND public.project_iam_authority(p.id) IS NOT NULL
    ORDER BY g.principal;
$function$;

CREATE OR REPLACE FUNCTION public.lock_cloud_organization(org_id bigint)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE caller_role text;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Organization authority changes require read committed isolation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.organization_memberships m
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal()) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT m.role INTO caller_role FROM public.organization_memberships m
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal();
    RETURN caller_role;
END;
$function$;

CREATE OR REPLACE FUNCTION public.lock_owned_workspace(workspace_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE parent_id bigint;
DECLARE current_parent bigint;
BEGIN
    IF NOT public.workspace_is_owner($1) THEN RETURN false; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Workspace authority changes require read committed isolation';
    END IF;
    SELECT w.organization INTO parent_id FROM public.workspace_ownership w WHERE w.workspace=$1;
    IF parent_id IS NOT NULL THEN
        PERFORM 1 FROM public.organizations o WHERE o.id=parent_id FOR UPDATE;
    END IF;
    PERFORM 1 FROM public.workspaces w WHERE w.id=$1 FOR UPDATE;
    SELECT w.organization INTO current_parent FROM public.workspace_ownership w WHERE w.workspace=$1;
    IF current_parent IS DISTINCT FROM parent_id THEN RETURN false; END IF;
    RETURN public.workspace_is_owner($1);
END;
$function$;

CREATE OR REPLACE FUNCTION public.lock_transfer_resources(source_workspace bigint, target_workspace bigint, target_organization bigint, project_id bigint)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    source_organization bigint;
    parent_organization bigint;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Resource transfers require read committed isolation';
    END IF;
    SELECT w.organization INTO source_organization FROM public.workspace_ownership w WHERE w.workspace=$1;
    SELECT w.organization INTO parent_organization FROM public.workspace_ownership w WHERE w.workspace=$2;

    -- Organization authority changes use the same parent-before-workspace lock order.
    PERFORM o.id FROM public.organizations o
        WHERE o.id IN (source_organization,parent_organization,$3) ORDER BY o.id FOR UPDATE;
    PERFORM w.id FROM public.workspaces w
        WHERE w.id IN ($1,$2) ORDER BY w.id FOR UPDATE;

    IF source_organization IS DISTINCT FROM (
        SELECT w.organization FROM public.workspace_ownership w WHERE w.workspace=$1
    ) OR parent_organization IS DISTINCT FROM (
        SELECT w.organization FROM public.workspace_ownership w WHERE w.workspace=$2
    ) THEN RETURN false; END IF;
    IF $4 IS NOT NULL THEN
        PERFORM 1 FROM public.projects p WHERE p.id=$4 AND p.workspace=$1 FOR UPDATE;
        IF NOT FOUND THEN RETURN false; END IF;
    END IF;
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.onboard_organization(candidate_principal bigint, candidate_org bigint, candidate_workspace bigint, candidate_project bigint, operation_key text, input_hash bytea, org_name text, org_slug text, workspace_name text, project_name text, owner_email text, correlation text)
 RETURNS TABLE(status integer, organization_id bigint, workspace_id bigint, project_id bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    identity_issuer text := current_setting('cloud.issuer', true);
    identity_subject text := current_setting('cloud.subject', true);
    actor_id bigint;
    actor_kind text;
    receipt public.organization_onboardings%ROWTYPE;
BEGIN
    IF NOT (SELECT organization_only FROM public.workspace_ownership_policy WHERE singleton)
       OR coalesce(identity_issuer, '') = ''
       OR coalesce(length(identity_subject), 0) NOT BETWEEN 1 AND 256
    THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(3940505264);
    SELECT p.id, p.kind INTO actor_id, actor_kind
      FROM public.identities i JOIN public.principals p ON p.id=i.principal
      WHERE i.issuer=identity_issuer AND i.subject=identity_subject;
    IF actor_id IS NULL THEN
        actor_id := candidate_principal;
        INSERT INTO public.principals (id,kind) VALUES (actor_id,'user');
        INSERT INTO public.identities (issuer,subject,principal) VALUES (identity_issuer,identity_subject,actor_id);
    ELSIF actor_kind <> 'user' THEN
        RETURN;
    END IF;
    PERFORM set_config('cloud.principal', actor_id::text, true);
    SELECT * INTO receipt FROM public.organization_onboardings WHERE principal=actor_id;
    IF FOUND THEN
        IF receipt.operation_key <> $5 OR receipt.input_hash <> $6 THEN
            RETURN QUERY SELECT 0, NULL::bigint, NULL::bigint, NULL::bigint;
        ELSIF EXISTS (
            SELECT 1 FROM public.organization_memberships m
            JOIN public.organizations o ON o.id=m.organization
            JOIN public.workspace_ownership w ON w.organization=o.id
            JOIN public.projects p ON p.workspace=w.workspace
            WHERE m.principal=actor_id AND m.organization=receipt.organization AND o.archived_at IS NULL
              AND w.workspace=receipt.workspace AND p.id=receipt.project
              AND EXISTS (SELECT 1 FROM public.workspace_memberships a
                WHERE a.workspace=w.workspace AND a.principal=actor_id AND a.revoked_at IS NULL)
        ) THEN
            RETURN QUERY SELECT 2, receipt.organization, receipt.workspace, receipt.project;
        ELSE
            RETURN QUERY SELECT -2, NULL::bigint, NULL::bigint, NULL::bigint;
        END IF;
        RETURN;
    END IF;

    IF public.create_cloud_organization(candidate_org, org_name, org_slug, owner_email, correlation) IS DISTINCT FROM 1 THEN
        RETURN QUERY SELECT -1, NULL::bigint, NULL::bigint, NULL::bigint;
        RETURN;
    END IF;
    IF public.create_owned_workspace(candidate_org, candidate_workspace, workspace_name, correlation) IS NULL THEN
        RAISE EXCEPTION 'organization onboarding workspace failed';
    END IF;
    IF public.create_workspace_project(candidate_workspace, candidate_project, project_name, correlation) IS NULL THEN
        RAISE EXCEPTION 'organization onboarding project failed';
    END IF;
    INSERT INTO public.organization_onboardings VALUES
        (actor_id, $5, $6, candidate_org, candidate_workspace, candidate_project);
    RETURN QUERY SELECT 1, candidate_org, candidate_workspace, candidate_project;
END
$function$;

CREATE OR REPLACE FUNCTION public.onboarding_saas_state(org bigint)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT coalesce(s.state,(SELECT x.state FROM public.instances x
        WHERE x.organization=r.organization AND x.id=r.setup_instance))
    FROM public.organization_onboardings r
    JOIN public.identities i ON i.principal=r.principal
    JOIN public.organizations o ON o.id=r.organization
    LEFT JOIN public.saas_installations s ON s.organization=r.organization
    WHERE r.organization=org AND o.archived_at IS NULL
      AND i.issuer=current_setting('cloud.issuer',true)
      AND i.subject=current_setting('cloud.subject',true)
$function$;

CREATE OR REPLACE FUNCTION public.operator_archive_onboarded_organization(org_id bigint, correlation text, actor_issuer text, actor_subject text, instance_name text, canonical_issuer text, expected_external text)
 RETURNS TABLE(status text, external_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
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
    canonical_issuer := public.customer_issuer($6);
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Organization archive requires read committed isolation';
    END IF;
    SELECT o.archived_at INTO archived FROM public.organizations o
        WHERE o.id=$1 AND EXISTS (SELECT 1 FROM public.organization_onboardings r WHERE r.organization=o.id)
        FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text; RETURN; END IF;
    SELECT array_agg(w.workspace ORDER BY w.workspace) INTO workspaces
        FROM public.workspace_ownership w WHERE w.organization=$1;
    workspaces := coalesce(workspaces,'{}');
    PERFORM 1 FROM public.workspaces w WHERE w.id=ANY(workspaces) ORDER BY w.id FOR UPDATE;
    SELECT array_agg(p.id ORDER BY p.id) INTO owned_projects FROM public.projects p WHERE p.workspace=ANY(workspaces);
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
        UPDATE public.organizations SET archived_at=coalesce(archived_at,now_at) WHERE id=$1;
        INSERT INTO public.operator_organization_audit
            (organization,staff_issuer,staff_subject,action,request_id,external_organization,
             revoked_memberships,closed_invitations,removed_bindings,revoked_credentials,at)
            VALUES ($1,$3,$4,'organization.archived',$2,previous,memberships,invitations,bindings,credentials,now_at);
    END IF;
    RETURN QUERY SELECT 'archived'::text,previous;
END;
$function$;

CREATE OR REPLACE FUNCTION public.operator_begin_customer_invitation(key text, invitation_name text, invitation_slug text, invitation_email text, given text, family text, instance_name text, canonical_issuer text, correlation text, actor_issuer text, actor_subject text)
 RETURNS TABLE(status text, invitation_id bigint, external_id text, subject text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    new_id bigint;
BEGIN
    canonical_issuer := public.customer_issuer($8);
    invitation_name := public.customer_trim(invitation_name);
    given := public.customer_trim(given);
    family := public.customer_trim(family);
    invitation_email := lower(public.customer_trim(invitation_email) COLLATE "C");
    PERFORM public.expire_customer_invitations($9);
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN
        -- Lock first; each check below is a new statement that sees what
        -- committed while this waited (an organization or instance just created).
        PERFORM public.lock_slug($3);
        IF NOT public.instance_slug_allowed($3) THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM public.organizations o WHERE o.slug=$3)
           OR EXISTS (SELECT 1 FROM public.instances x WHERE x.slug=$3) THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        new_id := public.next_cloud_id();
        INSERT INTO public.customer_invitations(id,operation_key,name,slug,email,given_name,family_name,
            provider_instance,issuer,state,staff_issuer,staff_subject,request_id,inviting_since,inviting_request)
            VALUES (new_id,$1,$2,$3,$4,$5,$6,$7,$8,'pending',$10,$11,$9,clock_timestamp(),$9)
            ON CONFLICT DO NOTHING;
        IF FOUND THEN
            PERFORM public.customer_event(new_id,NULL,'invite',NULL,'staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'pending'::text,new_id,NULL::text,NULL::text;
            RETURN;
        END IF;
        -- The same key committed meanwhile, or another invitation holds the slug.
        SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
        IF NOT FOUND THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
    END IF;
    IF inv.state IN ('revoked','expired') THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','operation_key_closed','staff',$10,$11,NULL,$9);
        RETURN QUERY SELECT inv.state,inv.id,NULL::text,NULL::text;
        RETURN;
    END IF;
    -- After the join the contact data is erased, so a replay compares the rest.
    IF inv.state IN ('pending','invited') AND (inv.name,inv.slug,inv.email,inv.given_name,inv.family_name,
            inv.provider_instance,inv.issuer) IS DISTINCT FROM ($2,$3,$4,$5,$6,$7,$8)
       OR inv.state IN ('joined','started') AND (inv.name,inv.slug,inv.provider_instance,inv.issuer)
            IS DISTINCT FROM ($2,$3,$7,$8) THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','operation_key_reused','staff',$10,$11,NULL,$9);
        RETURN QUERY SELECT 'conflict'::text,NULL::bigint,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF inv.state='pending' THEN
        IF inv.inviting_since>clock_timestamp()-interval '2 minutes' THEN
            PERFORM public.customer_event(inv.id,NULL,'rejected','provider_call_running','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'busy'::text,inv.id,NULL::text,NULL::text;
            RETURN;
        END IF;
        UPDATE public.customer_invitations SET inviting_since=clock_timestamp(),inviting_request=$9 WHERE id=inv.id;
    END IF;
    RETURN QUERY SELECT inv.state,inv.id,inv.external_id,inv.subject;
END $function$;

CREATE OR REPLACE FUNCTION public.operator_list_customer_invitations(before bigint, correlation text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE page jsonb;
BEGIN
    PERFORM public.expire_customer_invitations($2);
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id::text,'name',c.name,'slug',c.slug,'email',c.email,
        'state',c.state,'organization',c.organization::text,'externalOrganization',c.external_id,
        'staffSubject',c.staff_subject,'createdAt',extract(epoch FROM c.created_at)::bigint,
        'expiresAt',extract(epoch FROM c.expires_at)::bigint,'providerCleanup',c.provider_cleanup,
        'cleanupHold',h.reason IS NOT NULL,'holdReason',h.reason,'cleanupConfirmed',c.cleanup_confirmed,
        'providerRemoved',c.provider_removed_at IS NOT NULL,'organizationArchived',o.archived_at IS NOT NULL)
        ORDER BY c.id DESC),'[]')
      INTO page
      FROM (SELECT * FROM public.customer_invitations x WHERE $1 IS NULL OR x.id<$1 ORDER BY x.id DESC LIMIT 51) c
      LEFT JOIN public.organizations o ON o.id=c.organization
      CROSS JOIN LATERAL (SELECT CASE WHEN c.provider_cleanup THEN
          public.customer_cleanup_blocker(c,c.provider_instance,c.issuer) END AS blocker) b
      CROSS JOIN LATERAL (SELECT CASE WHEN b.blocker IN ('linked_elsewhere','provider_id_unknown')
          THEN b.blocker ELSE c.cleanup_hold END AS reason) h;
    RETURN jsonb_build_object('items',page #- '{50}','next',
        CASE WHEN jsonb_array_length(page)>50 THEN page->49->>'id' END);
END $function$;

CREATE OR REPLACE FUNCTION public.operator_list_instances(filter_state text, filter_offering text, filter_organization bigint, after_id bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',p.id::text,'organization',p.organization::text,'organizationName',p.organization_name,
        'organizationSlug',p.organization_slug,'project',p.project::text,'offering',p.offering,
        'revision',p.revision,'slug',p.slug,'state',p.state,'desiredGeneration',p.desired_generation,
        'observedGeneration',p.observed_generation,'progress',p.progress,'address',p.address,
        'deleteGraceSeconds',p.delete_grace_seconds,'deleteAfter',extract(epoch FROM p.delete_after)::bigint,
        'createdAt',extract(epoch FROM p.created_at)::bigint,'bound',p.bound) ORDER BY p.id),'[]')
    FROM (
        SELECT i.id,i.organization,c.name AS organization_name,c.slug AS organization_slug,i.project,
            o.slug AS offering,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
            i.progress,i.address,i.created_at,i.delete_after,public.instance_delete_grace(i) AS delete_grace_seconds,
            public.instance_bound(i.project,i.organization) AS bound
        FROM public.instances i
        JOIN public.offerings o ON o.id=i.offering
        JOIN public.organizations c ON c.id=i.organization
        WHERE i.id>$4 AND ($1 IS NULL OR i.state=$1) AND ($2 IS NULL OR o.slug=$2)
          AND ($3 IS NULL OR i.organization=$3)
        ORDER BY i.id LIMIT 51
    ) p;
$function$;

CREATE OR REPLACE FUNCTION public.operator_read_instance(instance_id bigint)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT jsonb_build_object('id',i.id::text,'organization',i.organization::text,'organizationName',c.name,
        'organizationSlug',c.slug,'project',i.project::text,'offering',o.slug,'offeringName',o.name,
        'revision',i.revision,'slug',i.slug,'state',i.state,'desiredGeneration',i.desired_generation,
        'observedGeneration',i.observed_generation,'progress',i.progress,'address',i.address,
        'deleteGraceSeconds',public.instance_delete_grace(i),
        'deleteAfter',extract(epoch FROM i.delete_after)::bigint,'createdAt',extract(epoch FROM i.created_at)::bigint,
        'bound',public.instance_bound(i.project,i.organization),
        'spec',r.spec,
        'values',coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=i.id),'{}'),
        'secrets',coalesce((SELECT jsonb_agg(jsonb_build_object('field',s.field,'origin',s.origin,'revision',s.revision,
            'revealed',s.revealed_at IS NOT NULL) ORDER BY s.field) FROM public.instance_secrets s WHERE s.instance=i.id),'[]'),
        -- ponytail: latest 100 events; page when an instance accumulates more.
        'events',coalesce((SELECT jsonb_agg(jsonb_build_object('id',e.id::text,'field',e.field,'action',e.action,
            'actor',e.actor::text,'operator',e.staff_subject IS NOT NULL,'staffSubject',e.staff_subject,
            'reason',e.reason,'revision',e.revision,'requestId',e.request_id,
            'at',extract(epoch FROM e.at)::bigint) ORDER BY e.id)
            FROM (SELECT * FROM public.instance_secret_events x WHERE x.instance=i.id ORDER BY x.id DESC LIMIT 100) e),'[]'))
    FROM public.instances i
    JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    JOIN public.organizations c ON c.id=i.organization
    WHERE i.id=$1;
$function$;

CREATE OR REPLACE FUNCTION public.operator_revoke_customer_invitation(invitation_id bigint, correlation text, actor_issuer text, actor_subject text, instance_name text, canonical_issuer text, deliberate boolean)
 RETURNS TABLE(status text, operation_key text, cleanup boolean, confirmed boolean, blocker text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    reason text;
BEGIN
    PERFORM public.expire_customer_invitations($2,$1);
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,false,false,NULL::text;
        RETURN;
    END IF;
    IF inv.state IN ('joined','started') THEN
        IF NOT EXISTS (SELECT 1 FROM public.organizations o
                WHERE o.id=inv.organization AND o.archived_at IS NOT NULL) THEN
            PERFORM public.customer_event(inv.id,NULL,'rejected','revoke_after_join','staff',$3,$4,NULL,$2);
            RETURN QUERY SELECT 'joined'::text,NULL::text,false,false,NULL::text;
            RETURN;
        END IF;
        IF NOT inv.provider_cleanup AND inv.provider_removed_at IS NULL THEN
            UPDATE public.customer_invitations SET provider_cleanup=true,next_cleanup_at=clock_timestamp() WHERE id=inv.id;
            PERFORM public.customer_event(inv.id,NULL,'cleanup','organization_archived','staff',$3,$4,NULL,$2);
        END IF;
    ELSIF inv.state IN ('pending','invited') THEN
        UPDATE public.customer_invitations SET state='revoked',email=NULL,given_name=NULL,family_name=NULL,
            provider_cleanup=true,next_cleanup_at=clock_timestamp() WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'revoked',NULL,'staff',$3,$4,NULL,$2);
    END IF;
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1;
    -- A foreign account is never overridden; the confirmation lifts only a
    -- verified-account hold.
    IF $7 AND inv.provider_cleanup AND NOT inv.cleanup_confirmed
       AND inv.cleanup_hold IS DISTINCT FROM 'foreign_account' THEN
        UPDATE public.customer_invitations SET cleanup_confirmed=true,next_cleanup_at=clock_timestamp(),
            cleanup_hold=NULLIF(cleanup_hold,'verified_account') WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'cleanup','verified_account_confirmed','staff',$3,$4,NULL,$2);
        inv.cleanup_confirmed := true;
    END IF;
    reason := CASE WHEN inv.provider_cleanup THEN public.customer_cleanup_blocker(inv,$5,$6) END;
    IF reason IS NOT NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'remove_failed',reason,'staff',$3,$4,NULL,$2);
    END IF;
    RETURN QUERY SELECT inv.state,inv.operation_key,inv.provider_cleanup,inv.cleanup_confirmed,reason;
END $function$;

CREATE OR REPLACE FUNCTION public.plugin_control_scope_live(scope jsonb)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
 SELECT CASE scope->>'kind'
   WHEN 'installation' THEN scope->>'id' IS NULL
   WHEN 'organization' THEN EXISTS (SELECT FROM public.organizations WHERE id=(scope->>'id')::bigint AND archived_at IS NULL)
   WHEN 'workspace' THEN EXISTS (SELECT FROM public.workspaces WHERE id=(scope->>'id')::bigint)
   WHEN 'project' THEN EXISTS (SELECT FROM public.projects WHERE id=(scope->>'id')::bigint)
   WHEN 'app' THEN EXISTS (SELECT FROM public.apps WHERE id=(scope->>'id')::bigint AND state<>3)
   ELSE false END
$function$;

CREATE OR REPLACE FUNCTION public.project_iam_authority(project_id bigint)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT CASE
        WHEN public.workspace_is_owner(p.workspace) THEN 'owner'
        WHEN EXISTS (
            SELECT 1 FROM public.project_roles g
            JOIN public.workspace_memberships m ON m.workspace=p.workspace AND m.principal=g.principal
            WHERE g.project=p.id AND g.principal=public.workspace_account_principal()
              AND g.customer_managed AND g.role='project.admin' AND m.revoked_at IS NULL
        ) THEN 'admin'
    END FROM public.projects p WHERE p.id=$1;
$function$;

CREATE OR REPLACE FUNCTION public.propose_resource_transfer(offer_id bigint, source_workspace bigint, project_id bigint, destination_kind text, destination_id bigint, correlation text, configured_source boolean DEFAULT false)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    workspace_id bigint := $2;
    source_owner public.workspace_ownership%ROWTYPE;
    recipient_account bigint;
    recipient_organization bigint;
    recipient_workspace bigint;
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    IF $3 IS NULL THEN
        CASE $4 WHEN 'account' THEN recipient_account := $5;
                WHEN 'organization' THEN recipient_organization := $5;
                ELSE RETURN NULL; END CASE;
    ELSE
        IF $4 <> 'workspace' THEN RETURN NULL; END IF;
        recipient_workspace := $5;
        SELECT p.workspace INTO workspace_id FROM public.projects p WHERE p.id=$3;
    END IF;
    IF public.workspace_owner_authority(workspace_id,actor_id) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF NOT public.lock_transfer_resources(workspace_id,recipient_workspace,recipient_organization,$3)
        OR public.workspace_owner_authority(workspace_id,actor_id) IS DISTINCT FROM true THEN RETURN NULL; END IF;
    IF $3 IS NULL THEN
        SELECT w.* INTO source_owner FROM public.workspace_ownership w WHERE w.workspace=workspace_id;
        IF NOT FOUND OR (source_owner.account IS DISTINCT FROM actor_id
            AND NOT public.transfer_organization_owner(source_owner.organization,actor_id))
            THEN RETURN NULL; END IF;
        IF (source_owner.account,source_owner.organization) IS NOT DISTINCT FROM
            (recipient_account,recipient_organization) THEN RETURN 0; END IF;
        IF (recipient_account IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public.principals p WHERE p.id=recipient_account AND p.kind='user'
        )) OR (recipient_organization IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public.organizations o WHERE o.id=recipient_organization AND o.archived_at IS NULL
        )) THEN RETURN NULL; END IF;
    ELSE
        IF recipient_workspace=workspace_id THEN RETURN 0; END IF;
        IF NOT EXISTS (SELECT 1 FROM public.workspace_ownership w WHERE w.workspace=recipient_workspace)
            THEN RETURN NULL; END IF;
        IF $7 OR NOT public.project_is_transferable($3) THEN RETURN -2; END IF;
    END IF;

    UPDATE public.resource_transfers t SET status='expired'
        WHERE t.status='pending' AND t.expires_at<=clock_timestamp()
          AND t.workspace=workspace_id AND t.project IS NOT DISTINCT FROM $3;
    INSERT INTO public.resource_transfers(id,workspace,project,source_account,source_organization,
        destination_account,destination_organization,destination_workspace,proposed_by,expires_at)
        VALUES($1,workspace_id,$3,source_owner.account,source_owner.organization,recipient_account,
               recipient_organization,recipient_workspace,actor_id,clock_timestamp()+interval '24 hours')
        ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    INSERT INTO public.resource_transfer_audit(transfer,actor,action,request_id)
        VALUES($1,actor_id,'transfer.proposed',$6);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.provision_saas_onboarding(org bigint, project_id bigint, requester bigint, correlation text, wanted text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    pin text;
    chosen bigint;
    chosen_revision integer;
    spec jsonb;
    revision_plan text;
    new_id bigint;
    candidate text;
BEGIN
    SELECT CASE WHEN managed THEN active ELSE nullif(current_setting('cloud.saas_plan',true),'') END
      INTO STRICT pin FROM public.saas_control WHERE singleton FOR SHARE;
    IF pin IS NULL THEN RETURN 0; END IF;
    SELECT o.id,o.active_revision,r.spec,r.plan INTO chosen,chosen_revision,spec,revision_plan
        FROM public.offerings o JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.saas_mode AND r.approved_at IS NOT NULL;
    IF NOT FOUND THEN
        UPDATE public.organization_onboardings SET setup_instance=NULL WHERE organization=$1;
        INSERT INTO public.saas_installations(organization,plan,request_id) VALUES ($1,pin,$4);
        INSERT INTO public.saas_audit(organization,attempt,state,request_id) VALUES ($1,0,'queued',$4);
        RETURN 1;
    END IF;
    IF revision_plan IS DISTINCT FROM pin THEN
        RAISE EXCEPTION 'The SaaS offering pins another plan than the active SaaS plan' USING ERRCODE='object_in_use';
    END IF;
    new_id := public.next_cloud_id();
    candidate := $5;
    IF candidate IS NULL THEN
        SELECT o.slug INTO STRICT candidate FROM public.organizations o WHERE o.id=$1;
    END IF;
    IF NOT public.instance_slug_allowed(candidate) THEN
        IF $5 IS NOT NULL THEN RETURN -1; END IF;
        candidate := 'i'||new_id;
    END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
            candidate||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN
        IF $5 IS NOT NULL THEN RETURN -1; END IF;
        candidate := 'i'||new_id;
        INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
            VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
                candidate||'.'||(spec->'target'->>'address_domain'));
    END IF;
    UPDATE public.organization_onboardings SET setup_instance=new_id WHERE organization=$1;
    PERFORM public.enqueue_instance_job(new_id,'apply',1,$3,$4);
    RETURN 1;
END $function$;

CREATE OR REPLACE FUNCTION public.read_identity_organization_binding(org_id bigint)
 RETURNS TABLE(revision bigint, state text, provider_instance text, issuer text, external_id text, external_name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT coalesce(l.revision,0),coalesce(l.state,'detached'),l.provider_instance,l.issuer,l.external_id,l.external_name
    FROM public.organizations o LEFT JOIN public.identity_organization_links l ON l.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL;
$function$;

CREATE OR REPLACE FUNCTION public.revoke_workspace_member_locked(workspace_id bigint, member_id bigint, correlation text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    removed_email text;
    removed_at timestamptz;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN
        RETURN NULL;
    END IF;
    UPDATE public.workspace_memberships m SET revoked_at=clock_timestamp()
      WHERE m.workspace=$1 AND m.principal=$2 AND m.revoked_at IS NULL
      RETURNING m.email,m.revoked_at INTO removed_email,removed_at;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE public.workspace_invitations i SET revoked_at=removed_at
      WHERE i.workspace=$1 AND i.email=removed_email AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    DELETE FROM public.project_roles r USING public.projects p
      WHERE r.project=p.id AND p.workspace=$1 AND r.principal=$2;
    DELETE FROM public.workload_log_grants g USING public.projects p
      WHERE g.project=p.id AND p.workspace=$1 AND g.principal=$2;
    DELETE FROM public.build_log_grants g USING public.projects p
      WHERE g.project=p.id AND p.workspace=$1 AND g.principal=$2;
    DELETE FROM public.project_action_grants g USING public.projects p
      WHERE g.project=p.id AND p.workspace=$1 AND g.principal=$2;
    UPDATE public.mcp_delegation_permissions permission SET revoked_at=removed_at
      FROM public.mcp_delegations d, public.projects p
      WHERE permission.delegation=d.id AND permission.project=p.id
        AND d.principal=$2 AND p.workspace=$1 AND permission.revoked_at IS NULL;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,action,request_id)
        VALUES ($1,actor_id,$2,'workspace.member.revoked',$3);
    RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.start_customer_setup(correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    caller bigint := public.customer_principal();
    caller_role text;
    receipt public.organization_onboardings%ROWTYPE;
    chained boolean;
    ordered integer;
    owner_id bigint;
    owner_state text;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.issuer=current_setting('cloud.issuer',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started');
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Archive locks the organization before erasing the invitation contact.
    -- Follow that order and recheck both membership and invitation after waiting.
    caller_role := public.lock_cloud_organization(inv.organization);
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.id=inv.id AND c.organization=inv.organization
          AND c.issuer=current_setting('cloud.issuer',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT r.* INTO receipt FROM public.organization_onboardings r
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=r.organization
        JOIN public.projects p ON p.id=r.project AND p.workspace=w.workspace
        WHERE r.organization=inv.organization AND r.principal=caller;
    chained := FOUND;
    IF NOT chained OR caller_role IS NULL OR caller_role NOT IN ('owner','admin') THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','start_onboarding_chain_broken','account',NULL,NULL,caller,$1);
        RETURN -2;
    END IF;
    -- Hold the same snapshot of the mode for the replay check and the order.
    PERFORM FROM public.saas_control WHERE singleton FOR SHARE;
    SELECT x.id,x.state INTO owner_id,owner_state
        FROM public.instances x JOIN public.offerings f ON f.id=x.offering
        WHERE x.organization=inv.organization AND x.state<>'deleted'
          AND (x.id=receipt.setup_instance OR (f.saas_mode AND x.slug=inv.slug))
        ORDER BY (x.id=receipt.setup_instance) DESC LIMIT 1 FOR SHARE OF x;
    IF EXISTS (SELECT FROM public.saas_installations s WHERE s.organization=inv.organization) THEN
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
    ELSIF owner_state='deleting' THEN
        ordered := -8;
    ELSIF owner_id IS NOT NULL THEN
        IF owner_id IS DISTINCT FROM receipt.setup_instance THEN
            UPDATE public.organization_onboardings SET setup_instance=owner_id WHERE organization=inv.organization;
        END IF;
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
    ELSE
        BEGIN
            PERFORM set_config('cloud.customer_invitation',inv.id::text,true);
            ordered := public.provision_saas_onboarding(receipt.organization,receipt.project,caller,$1,inv.slug);
            PERFORM set_config('cloud.customer_invitation','',true);
        EXCEPTION WHEN object_in_use THEN
            ordered := -9;
        END;
        ordered := CASE ordered WHEN 0 THEN -6 WHEN -1 THEN -7 ELSE ordered END;
    END IF;
    IF ordered<0 THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected',CASE ordered WHEN -6 THEN 'start_no_saas_plan'
            WHEN -7 THEN 'start_slug_unavailable' WHEN -8 THEN 'start_instance_deleting'
            ELSE 'start_saas_plan_mismatch' END,'account',NULL,NULL,caller,$1);
        RETURN ordered;
    END IF;
    IF ordered=1 THEN
        UPDATE public.customer_invitations SET state='started' WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'started',NULL,'account',NULL,NULL,caller,$1);
    END IF;
    RETURN ordered;
END $function$;

CREATE OR REPLACE FUNCTION public.transfer_organization_owner(organization_id bigint, actor_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.organization_memberships m
        JOIN public.organizations o ON o.id=m.organization
        WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=$2 AND m.role='owner'
    );
$function$;

CREATE OR REPLACE FUNCTION public.update_cloud_organization(org_id bigint, org_name text, org_slug text, correlation text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF $3 IS NOT NULL THEN PERFORM public.lock_slug($3); END IF;
    IF $3 IS NOT NULL AND $3 IS DISTINCT FROM (SELECT o.slug FROM public.organizations o WHERE o.id=$1)
       AND (public.customer_slug_held($3)
            OR EXISTS (SELECT 1 FROM public.customer_invitations c WHERE c.organization=$1 AND c.state='joined')) THEN
        RETURN 0;
    END IF;
    BEGIN
        UPDATE public.organizations SET name=coalesce($2,name),slug=coalesce($3,slug) WHERE id=$1;
    EXCEPTION WHEN unique_violation THEN RETURN 0;
    END;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.updated',$4);
    RETURN 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.verify_workspace_ownership_policy(require_organization boolean)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE enabled boolean;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy;
    IF enabled OR NOT require_organization THEN RETURN enabled = require_organization; END IF;
    LOCK TABLE public.organizations IN SHARE ROW EXCLUSIVE MODE;
    LOCK TABLE public.workspace_ownership IN SHARE ROW EXCLUSIVE MODE;
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR UPDATE;
    IF enabled THEN RETURN true; END IF;
    IF EXISTS (
        SELECT 1 FROM public.workspaces w
        LEFT JOIN public.workspace_ownership o ON o.workspace=w.id
        WHERE o.organization IS NULL
    ) OR EXISTS (SELECT 1 FROM public.personal_workspaces)
    THEN RETURN false; END IF;
    UPDATE public.workspace_ownership_policy SET organization_only=true;
    RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION public.workspace_custom_role_allows(project_id bigint, caller bigint, requested text)
 RETURNS boolean
 LANGUAGE sql
 STRICT SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT $3=ANY(r.permissions) AND r.disabled_at IS NULL
      FROM public.projects p
      JOIN public.workspace_memberships m ON m.workspace=p.workspace
      JOIN public.workspace_roles r ON (r.workspace,r.id)=(m.workspace,m.custom_role)
      JOIN public.identities i ON i.principal=m.principal
      WHERE p.id=$1 AND p.id::text=current_setting('cloud.project',true) AND m.principal=$2 AND m.revoked_at IS NULL
        AND i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true)
      FOR SHARE OF r;
$function$;

CREATE OR REPLACE FUNCTION public.workspace_owner_authority(workspace_id bigint, principal_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal=$2 AND m.role='owner' AND m.revoked_at IS NULL
    ) OR EXISTS (
        SELECT 1 FROM public.workspace_ownership w
        JOIN public.organizations o ON o.id=w.organization AND o.archived_at IS NULL
        JOIN public.organization_memberships m ON m.organization=o.id
        WHERE w.workspace=$1 AND m.principal=$2 AND m.role='owner'
    );
$function$;

CREATE OR REPLACE FUNCTION public.workspace_project_blocked(project_id bigint)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT public.cloud_project_archived($1) OR EXISTS (
        SELECT 1 FROM public.workspace_memberships m JOIN public.projects p ON p.workspace=m.workspace
        WHERE p.id=$1 AND m.principal=NULLIF(current_setting('cloud.principal', true),'')::bigint
          AND m.revoked_at IS NOT NULL
    );
$function$;

CREATE OR REPLACE FUNCTION public.workspace_project_membership_unarchived(project_id bigint, caller bigint)
 RETURNS boolean
 LANGUAGE sql
 STRICT SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
    SELECT m.revoked_at IS NOT NULL
      FROM public.workspace_memberships m JOIN public.projects p ON p.workspace=m.workspace
      JOIN public.identities i ON i.principal=m.principal
      WHERE p.id=$1 AND m.principal=$2 AND p.id::text=current_setting('cloud.project',true)
        AND i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true)
      FOR SHARE OF m;
$function$;
