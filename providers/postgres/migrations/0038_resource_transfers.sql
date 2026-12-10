CREATE TABLE resource_transfers (
    id bigint PRIMARY KEY CHECK (id > 0),
    workspace bigint NOT NULL REFERENCES organizations,
    project bigint REFERENCES projects,
    source_account bigint REFERENCES principals,
    source_organization bigint REFERENCES cloud_organizations,
    destination_account bigint REFERENCES principals,
    destination_organization bigint REFERENCES cloud_organizations,
    destination_workspace bigint REFERENCES organizations,
    proposed_by bigint NOT NULL REFERENCES principals,
    accepted_by bigint REFERENCES principals,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','cancelled','expired')),
    expires_at timestamptz NOT NULL,
    CHECK (
        (project IS NULL AND (source_account IS NULL) <> (source_organization IS NULL)
            AND (destination_account IS NULL) <> (destination_organization IS NULL) AND destination_workspace IS NULL)
        OR (project IS NOT NULL AND source_account IS NULL AND source_organization IS NULL
            AND destination_account IS NULL AND destination_organization IS NULL
            AND destination_workspace IS NOT NULL AND destination_workspace<>workspace)
    ),
    CHECK ((status='accepted') = (accepted_by IS NOT NULL))
);

CREATE UNIQUE INDEX one_pending_workspace_transfer ON resource_transfers(workspace)
    WHERE status='pending' AND project IS NULL;
CREATE UNIQUE INDEX one_pending_project_transfer ON resource_transfers(project)
    WHERE status='pending' AND project IS NOT NULL;
CREATE INDEX resource_transfers_outgoing ON resource_transfers(proposed_by,id);
CREATE INDEX resource_transfers_incoming_account ON resource_transfers(destination_account,id)
    WHERE destination_account IS NOT NULL;
CREATE INDEX resource_transfers_incoming_organization ON resource_transfers(destination_organization,id)
    WHERE destination_organization IS NOT NULL;
CREATE INDEX resource_transfers_incoming_workspace ON resource_transfers(destination_workspace,id)
    WHERE destination_workspace IS NOT NULL;
ALTER TABLE resource_transfers ENABLE ROW LEVEL SECURITY;

CREATE TABLE resource_transfer_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transfer bigint NOT NULL REFERENCES resource_transfers,
    actor bigint NOT NULL REFERENCES principals,
    action text NOT NULL CHECK (action IN ('transfer.proposed','transfer.accepted','transfer.cancelled')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX resource_transfer_audit_transfer ON resource_transfer_audit(transfer,id);
ALTER TABLE resource_transfer_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION transfer_organization_owner(organization_id bigint, actor_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.organization_memberships m
        JOIN public.cloud_organizations o ON o.id=m.organization
        WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=$2 AND m.role='owner'
    );
$$;

CREATE FUNCTION lock_transfer_resources(source_workspace bigint, target_workspace bigint, target_organization bigint, project_id bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
    PERFORM o.id FROM public.cloud_organizations o
        WHERE o.id IN (source_organization,parent_organization,$3) ORDER BY o.id FOR UPDATE;
    PERFORM w.id FROM public.organizations w
        WHERE w.id IN ($1,$2) ORDER BY w.id FOR UPDATE;

    IF source_organization IS DISTINCT FROM (
        SELECT w.organization FROM public.workspace_ownership w WHERE w.workspace=$1
    ) OR parent_organization IS DISTINCT FROM (
        SELECT w.organization FROM public.workspace_ownership w WHERE w.workspace=$2
    ) THEN RETURN false; END IF;
    IF $4 IS NOT NULL THEN
        PERFORM 1 FROM public.projects p WHERE p.id=$4 AND p.organization=$1 FOR UPDATE;
        IF NOT FOUND THEN RETURN false; END IF;
    END IF;
    RETURN true;
END;
$$;

CREATE FUNCTION project_is_transferable(project_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    -- A project with workloads or grants needs a separate migration flow to retire source authority.
    SELECT EXISTS (SELECT 1 FROM public.projects p WHERE p.id=$1 AND p.account_managed AND p.reserved=0)
       AND NOT EXISTS (SELECT 1 FROM public.apps a WHERE a.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.project_roles r WHERE r.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.project_action_grants g WHERE g.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.workload_identity_grants g WHERE g.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.mcp_delegation_permissions m WHERE m.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.personal_workspaces w WHERE w.default_project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.socket_sessions s
           WHERE (s.watch_project=$1 OR s.follow_project=$1) AND s.expires_at>clock_timestamp());
$$;

CREATE FUNCTION resource_transfer_destination(
    destination_account bigint, destination_organization bigint, destination_workspace bigint, actor_id bigint
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE WHEN $1 IS NOT NULL THEN $1=$4
                WHEN $2 IS NOT NULL THEN public.transfer_organization_owner($2,$4)
                ELSE public.workspace_owner_authority($3,$4) END;
$$;

CREATE FUNCTION list_resource_transfers(transfer_id bigint, after_id bigint)
RETURNS TABLE (id bigint,kind text,resource_id bigint,destination_kind text,destination_id bigint,
    proposed_by bigint,status text,expires_at bigint,can_accept boolean,can_cancel boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH caller AS (SELECT public.workspace_account_principal() AS id)
    SELECT t.id,CASE WHEN t.project IS NULL THEN 'workspace' ELSE 'project' END,
      coalesce(t.project,t.workspace),
      CASE WHEN t.destination_account IS NOT NULL THEN 'account'
           WHEN t.destination_organization IS NOT NULL THEN 'organization' ELSE 'workspace' END,
      coalesce(t.destination_account,t.destination_organization,t.destination_workspace),t.proposed_by,
      CASE WHEN t.status='pending' AND t.expires_at<=clock_timestamp() THEN 'expired' ELSE t.status END,
      extract(epoch FROM t.expires_at)::bigint,
      t.status='pending' AND t.expires_at>clock_timestamp() AND destination.allowed,
      t.status='pending' AND t.expires_at>clock_timestamp() AND (t.proposed_by=c.id OR destination.allowed)
    FROM public.resource_transfers t CROSS JOIN caller c
    CROSS JOIN LATERAL (SELECT public.resource_transfer_destination(t.destination_account,t.destination_organization,
        t.destination_workspace,c.id) AS allowed) destination
    WHERE c.id IS NOT NULL AND (t.proposed_by=c.id OR t.accepted_by=c.id OR destination.allowed)
      AND ($1 IS NULL OR t.id=$1) AND t.id>$2
    ORDER BY t.id LIMIT 51;
$$;

CREATE FUNCTION propose_resource_transfer(offer_id bigint, source_workspace bigint, project_id bigint,
    destination_kind text, destination_id bigint, correlation text, configured_source boolean DEFAULT false)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
        SELECT p.organization INTO workspace_id FROM public.projects p WHERE p.id=$3;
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
            SELECT 1 FROM public.cloud_organizations o WHERE o.id=recipient_organization AND o.archived_at IS NULL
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
$$;

CREATE FUNCTION accept_resource_transfer(offer_id bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
        UPDATE public.projects p SET organization=offer.destination_workspace
            WHERE p.id=offer.project AND p.organization=offer.workspace;
        IF NOT FOUND THEN RETURN 0; END IF;
    END IF;
    UPDATE public.resource_transfers t SET status='accepted',accepted_by=actor_id WHERE t.id=$1;
    INSERT INTO public.resource_transfer_audit(transfer,actor,action,request_id)
        VALUES($1,actor_id,'transfer.accepted',$2);
    RETURN 1;
END;
$$;

CREATE FUNCTION cancel_resource_transfer(offer_id bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    offer public.resource_transfers%ROWTYPE;
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    SELECT t.* INTO offer FROM public.resource_transfers t WHERE t.id=$1 FOR UPDATE;
    IF NOT FOUND OR (offer.proposed_by<>actor_id AND public.resource_transfer_destination(offer.destination_account,
        offer.destination_organization,offer.destination_workspace,actor_id) IS DISTINCT FROM true)
        THEN RETURN NULL; END IF;
    IF offer.status='cancelled' THEN RETURN 1; END IF;
    IF offer.status<>'pending' OR offer.expires_at<=clock_timestamp() THEN RETURN 0; END IF;
    UPDATE public.resource_transfers t SET status='cancelled' WHERE t.id=$1;
    INSERT INTO public.resource_transfer_audit(transfer,actor,action,request_id)
        VALUES($1,actor_id,'transfer.cancelled',$2);
    RETURN 1;
END;
$$;

REVOKE ALL ON FUNCTION transfer_organization_owner(bigint,bigint),
    lock_transfer_resources(bigint,bigint,bigint,bigint),project_is_transferable(bigint),
    resource_transfer_destination(bigint,bigint,bigint,bigint),list_resource_transfers(bigint,bigint),
    propose_resource_transfer(bigint,bigint,bigint,text,bigint,text,boolean),accept_resource_transfer(bigint,text),
    cancel_resource_transfer(bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_resource_transfers(bigint,bigint),
    propose_resource_transfer(bigint,bigint,bigint,text,bigint,text,boolean),accept_resource_transfer(bigint,text),
    cancel_resource_transfer(bigint,text) TO spitzli_api;
