CREATE TABLE identity_organization_links (
    organization bigint PRIMARY KEY REFERENCES cloud_organizations,
    provider_instance text NOT NULL CHECK (provider_instance ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
    revision bigint NOT NULL CHECK (revision > 0),
    provisioning_key text NOT NULL UNIQUE CHECK (provisioning_key ~ '^[0-9a-f]{32}$'),
    provisioning_name text CHECK (char_length(provisioning_name) BETWEEN 1 AND 100),
    external_id text CHECK (octet_length(external_id) BETWEEN 1 AND 256),
    external_name text CHECK (char_length(external_name) BETWEEN 1 AND 256),
    state text NOT NULL CHECK (state IN ('pending','unknown','linked','detached')),
    operation text CHECK (operation IN ('link','provision')),
    target_id text CHECK (octet_length(target_id) BETWEEN 1 AND 256),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (issuer,external_id),
    CHECK ((state='linked') = (external_id IS NOT NULL)),
    CHECK ((state='linked') = (external_name IS NOT NULL)),
    CHECK ((state IN ('pending','unknown')) = (operation IS NOT NULL)),
    CHECK ((operation IS NOT DISTINCT FROM 'link') = (target_id IS NOT NULL))
);

CREATE TABLE identity_organization_link_audit (
    request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    organization bigint NOT NULL REFERENCES cloud_organizations,
    provider_instance text NOT NULL,
    issuer text NOT NULL,
    staff_issuer text NOT NULL,
    staff_subject text NOT NULL,
    operation text NOT NULL CHECK (operation IN ('link','provision','reconcile','detach')),
    outcome text NOT NULL CHECK (outcome IN ('pending','applied','rejected','unknown')),
    target_id text,
    external_id text,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz
);

ALTER TABLE identity_organization_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_organization_link_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION read_identity_organization_binding(org_id bigint) RETURNS TABLE (
    revision bigint, state text, provider_instance text, issuer text, external_id text, external_name text
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(l.revision,0),coalesce(l.state,'detached'),l.provider_instance,l.issuer,l.external_id,l.external_name
    FROM public.cloud_organizations o LEFT JOIN public.identity_organization_links l ON l.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL;
$$;

CREATE FUNCTION begin_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text,
    desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text
) RETURNS TABLE (status text, provisioning_key text, proposed_name text, operation text, target_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    org_name text;
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
    stable_name text;
BEGIN
    SELECT o.name INTO org_name FROM public.cloud_organizations o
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
$$;

CREATE FUNCTION finish_identity_organization_binding(
    org_id bigint, correlation text, result text, resolved_id text, resolved_name text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    link public.identity_organization_links%ROWTYPE;
    recorded_outcome text := $3;
    result_status text := $3;
BEGIN
    IF $3 NOT IN ('applied','rejected','unknown') THEN RAISE EXCEPTION 'Invalid organization binding outcome'; END IF;
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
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
$$;

CREATE FUNCTION detach_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text,
    correlation text, actor_issuer text, actor_subject text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE link public.identity_organization_links%ROWTYPE;
BEGIN
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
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
$$;

-- An external operation may be in flight after the transaction that recorded
-- its intent. Archive only after that operation is reconciled and detached.
CREATE OR REPLACE FUNCTION archive_cloud_organization(org_id bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.workspace_ownership WHERE organization=$1) THEN RETURN 0; END IF;
    IF EXISTS (SELECT 1 FROM public.identity_organization_links l WHERE l.organization=$1 AND l.state<>'detached')
    THEN RETURN 2; END IF;
    UPDATE public.cloud_organizations SET archived_at=clock_timestamp() WHERE id=$1;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.archived',$2);
    RETURN 1;
END;
$$;

REVOKE ALL ON FUNCTION read_identity_organization_binding(bigint),
    begin_identity_organization_binding(bigint,bigint,text,text,text,text,text,text,text,text),
    finish_identity_organization_binding(bigint,text,text,text,text),
    detach_identity_organization_binding(bigint,bigint,text,text,text,text,text) FROM PUBLIC;
