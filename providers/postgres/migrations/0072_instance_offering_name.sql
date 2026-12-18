-- Show the name pinned to the instance revision, including invite-only
-- offerings. Retain the slug, row filters and grants from migration 0069.
-- Adding a result column requires recreating both functions.
DROP FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint);
CREATE FUNCTION list_instances(org bigint, visible bigint[], after_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, delete_grace_seconds integer, offering_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,public.instance_delete_grace(i),
        coalesce(nullif(r.spec #>> '{branding,display_name}',''),o.name)
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.organization=$1 AND i.project=ANY($2) AND i.id>$3 AND public.instance_caller_role($1) IS NOT NULL
      AND public.instance_bound(i.project,i.organization)
    ORDER BY i.id LIMIT 51;
$$;

-- Reads and writes below are bound to the project the API authorized.
CREATE FUNCTION read_instance(instance_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, delete_grace_seconds integer, spec jsonb, entries jsonb, secrets jsonb, offering_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,public.instance_delete_grace(i),public.customer_offering_spec(r.spec),
        coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=i.id),'{}'),
        coalesce((SELECT jsonb_agg(jsonb_build_object('field',s.field,'origin',s.origin,'revision',s.revision,
            'revealed',s.revealed_at IS NOT NULL) ORDER BY s.field) FROM public.instance_secrets s WHERE s.instance=i.id),'[]'),
        coalesce(nullif(r.spec #>> '{branding,display_name}',''),o.name)
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization);
$$;

REVOKE ALL ON FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint) TO spitzli_api;
