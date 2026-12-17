CREATE FUNCTION begin_scoped_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text,
    desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text,
    allowed_ids text[], allow_provisioning boolean
) RETURNS TABLE (status text, provisioning_key text, proposed_name text, operation text, target_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
BEGIN
    -- Serialize permission checks and the claim on the same row used by begin and detach.
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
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
    IF (next_operation='provision' AND (NOT coalesce($12,false) OR $11 IS NOT NULL))
       OR (next_operation='link' AND $11 IS NOT NULL AND NOT coalesce(next_target=ANY($11),false)) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    RETURN QUERY SELECT *
        FROM public.begin_identity_organization_binding($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
END;
$$;
REVOKE ALL ON FUNCTION begin_scoped_identity_organization_binding(
    bigint,bigint,text,text,text,text,text,text,text,text,text[],boolean
) FROM PUBLIC;
