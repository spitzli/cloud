-- Read views for the Console and operator panel (ADR 0009).

-- Catalog offerings a member of the organization can create, reduced to the
-- customer view of the specification (0062 customer_offering_spec).
CREATE FUNCTION list_catalog_offerings(org bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('slug',o.slug,'name',o.name,'revision',r.revision,
        'spec',public.customer_offering_spec(r.spec)) ORDER BY o.name,o.id),'[]')
    FROM public.offerings o
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
    WHERE o.visibility='catalog' AND r.approved_at IS NOT NULL
      AND public.instance_caller_role($1) IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION list_catalog_offerings(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_catalog_offerings(bigint) TO spitzli_api;

-- Operator functions run under the installation configuration role and are
-- granted by installation provisioning, like operator_list_offerings.
-- ponytail: 50 per page by ID; add an index per filter when installations grow.
CREATE FUNCTION operator_list_instances(filter_state text, filter_offering text, filter_organization bigint,
    after_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id',p.id::text,'organization',p.organization::text,'organizationName',p.organization_name,
        'organizationSlug',p.organization_slug,'project',p.project::text,'offering',p.offering,
        'revision',p.revision,'slug',p.slug,'state',p.state,'desiredGeneration',p.desired_generation,
        'observedGeneration',p.observed_generation,'progress',p.progress,'address',p.address,
        'createdAt',extract(epoch FROM p.created_at)::bigint,'bound',p.bound) ORDER BY p.id),'[]')
    FROM (
        SELECT i.id,i.organization,c.name AS organization_name,c.slug AS organization_slug,i.project,
            o.slug AS offering,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
            i.progress,i.address,i.created_at,public.instance_bound(i.project,i.organization) AS bound
        FROM public.instances i
        JOIN public.offerings o ON o.id=i.offering
        JOIN public.cloud_organizations c ON c.id=i.organization
        WHERE i.id>$4 AND ($1 IS NULL OR i.state=$1) AND ($2 IS NULL OR o.slug=$2)
          AND ($3 IS NULL OR i.organization=$3)
        ORDER BY i.id LIMIT 51
    ) p;
$$;

-- One instance with non-secret values, secret status and the secret event
-- trail. Never ciphertext. Operator views show instances whose ownership chain
-- broke with bound=false instead of hiding them; reveals stay refused.
CREATE FUNCTION operator_read_instance(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('id',i.id::text,'organization',i.organization::text,'organizationName',c.name,
        'organizationSlug',c.slug,'project',i.project::text,'offering',o.slug,'offeringName',o.name,
        'revision',i.revision,'slug',i.slug,'state',i.state,'desiredGeneration',i.desired_generation,
        'observedGeneration',i.observed_generation,'progress',i.progress,'address',i.address,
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
    JOIN public.cloud_organizations c ON c.id=i.organization
    WHERE i.id=$1;
$$;

REVOKE ALL ON FUNCTION operator_list_instances(text,text,bigint,bigint), operator_read_instance(bigint) FROM PUBLIC;
