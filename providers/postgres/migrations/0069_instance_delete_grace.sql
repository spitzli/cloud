-- Keep the decision with the correlated delete job, including after cancellation
-- or retry. Older jobs have no recorded duration.
ALTER TABLE instance_jobs ADD COLUMN delete_grace_seconds integer
    CHECK (delete_grace_seconds IS NULL OR (kind='delete' AND delete_grace_seconds BETWEEN 0 AND 2592000));

-- Before scheduling, NULL selects the installation default. Afterwards
-- NULL means the historical duration is unknown.
CREATE FUNCTION instance_delete_grace(i public.instances) RETURNS integer
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE WHEN i.delete_after IS NOT NULL THEN
            (SELECT j.delete_grace_seconds FROM public.instance_jobs j
             WHERE j.instance=i.id AND j.kind='delete' AND j.generation=i.desired_generation)
        ELSE (SELECT (r.spec #>> '{lifecycle,delete_grace}')::integer FROM public.offering_revisions r
         WHERE (r.offering,r.revision)=(i.offering,i.revision)) END;
$$;
REVOKE ALL ON FUNCTION instance_delete_grace(public.instances) FROM PUBLIC;

DROP FUNCTION delete_instance(bigint,text,text,integer);
CREATE FUNCTION delete_instance(instance_id bigint, confirm_slug text, correlation text,
    grace_seconds integer, min_seconds integer, max_seconds integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current public.instances%ROWTYPE;
    caller_role text;
    effective integer;
BEGIN
    IF $4 IS NULL OR $5 IS NULL OR $6 IS NULL OR $5 < 0 OR $6 > 2592000
        OR $4 NOT BETWEEN $5 AND $6 THEN
        RAISE EXCEPTION 'Invalid deletion grace period' USING ERRCODE='check_violation';
    END IF;
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(current.organization);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    IF current.state IN ('deleting','deleted') THEN RETURN -3; END IF;
    IF current.slug IS DISTINCT FROM $2 THEN RETURN 0; END IF;
    effective := least(greatest(coalesce(public.instance_delete_grace(current), $4), $5), $6);
    UPDATE public.instances SET state='deleting',desired_generation=desired_generation+1,
        delete_after=clock_timestamp()+make_interval(secs=>effective) WHERE id=$1 RETURNING * INTO current;
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
        WHERE j.instance=$1 AND j.outcome IS NULL AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp());
    INSERT INTO public.instance_jobs(instance,kind,generation,requested_by,request_id,due_at,delete_grace_seconds)
        VALUES ($1,'delete',current.desired_generation,public.workspace_account_principal(),$3,current.delete_after,effective);
    RETURN 1;
END $$;
REVOKE ALL ON FUNCTION delete_instance(bigint,text,text,integer,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION delete_instance(bigint,text,text,integer,integer,integer) TO spitzli_api;

-- Changing the table return types requires recreating these two functions.
DROP FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint);
CREATE FUNCTION list_instances(org bigint, visible bigint[], after_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, delete_grace_seconds integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,public.instance_delete_grace(i)
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    WHERE i.organization=$1 AND i.project=ANY($2) AND i.id>$3 AND public.instance_caller_role($1) IS NOT NULL
      AND public.instance_bound(i.project,i.organization)
    ORDER BY i.id LIMIT 51;
$$;

-- Reads and writes below are bound to the project the API authorized.
CREATE FUNCTION read_instance(instance_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, delete_grace_seconds integer, spec jsonb, entries jsonb, secrets jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,public.instance_delete_grace(i),public.customer_offering_spec(r.spec),
        coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=i.id),'{}'),
        coalesce((SELECT jsonb_agg(jsonb_build_object('field',s.field,'origin',s.origin,'revision',s.revision,
            'revealed',s.revealed_at IS NOT NULL) ORDER BY s.field) FROM public.instance_secrets s WHERE s.instance=i.id),'[]')
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization);
$$;

REVOKE ALL ON FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_instances(bigint,bigint[],bigint), read_instance(bigint) TO spitzli_api;

CREATE OR REPLACE FUNCTION list_catalog_offerings(org bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('slug',o.slug,'name',o.name,'revision',r.revision,
        'deleteGraceSeconds',(r.spec #>> '{lifecycle,delete_grace}')::integer,
        'spec',public.customer_offering_spec(r.spec)) ORDER BY o.name,o.id),'[]')
    FROM public.offerings o
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
    WHERE o.visibility='catalog' AND r.approved_at IS NOT NULL
      AND public.instance_caller_role($1) IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION operator_list_instances(filter_state text, filter_offering text, filter_organization bigint,
    after_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
        JOIN public.cloud_organizations c ON c.id=i.organization
        WHERE i.id>$4 AND ($1 IS NULL OR i.state=$1) AND ($2 IS NULL OR o.slug=$2)
          AND ($3 IS NULL OR i.organization=$3)
        ORDER BY i.id LIMIT 51
    ) p;
$$;

-- One instance with non-secret values, secret status and the secret event
-- trail. Never ciphertext. Operator views show instances whose ownership chain
-- broke with bound=false instead of hiding them; reveals stay refused.
CREATE OR REPLACE FUNCTION operator_read_instance(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
    JOIN public.cloud_organizations c ON c.id=i.organization
    WHERE i.id=$1;
$$;
