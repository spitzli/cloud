-- Maylily IDs are unique, not a global ordering barrier. Only old rows
-- need their historical approximation reconstructed from the packed time.
ALTER TABLE public.operations ADD COLUMN enqueued_at timestamptz;
UPDATE public.operations SET enqueued_at=to_timestamp(1767225600+(id >> 22)/1000.0);
ALTER TABLE public.operations ALTER COLUMN enqueued_at SET NOT NULL,
    ALTER COLUMN enqueued_at SET DEFAULT clock_timestamp();
ALTER TABLE public.app_builds ADD COLUMN enqueued_at timestamptz;
UPDATE public.app_builds SET enqueued_at=to_timestamp(1767225600+(id >> 22)/1000.0);
ALTER TABLE public.app_builds ALTER COLUMN enqueued_at SET NOT NULL,
    ALTER COLUMN enqueued_at SET DEFAULT clock_timestamp();

DROP INDEX public.app_builds_claimable;
CREATE INDEX app_builds_claimable ON public.app_builds(project,enqueued_at,id) WHERE state IN (1,2);
CREATE INDEX customer_invitations_created ON public.customer_invitations(created_at,id);

-- Preserve the function OID and existing monitoring grants.
CREATE OR REPLACE FUNCTION public.cloud_queue_metrics()
RETURNS TABLE (
    queue text, waiting bigint, leased bigint, failed bigint, retried bigint,
    unknown bigint, oldest_waiting_seconds double precision
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    WITH provisioning AS (
        SELECT o.*, state=1 OR (state=2 AND lease_until<=statement_timestamp())
            OR (state=5 AND due<=statement_timestamp()
                AND (lease_until IS NULL OR lease_until<=statement_timestamp())) AS pending
        FROM public.operations o
    ), builds AS (
        SELECT b.*, state=1 OR (state=2 AND lease_until<=statement_timestamp()) AS pending
        FROM public.app_builds b
    ), reports AS (
        SELECT r.*, b.enqueued_at, r.check_state <> b.state
            OR (o.id IS NOT NULL AND r.deployment_state <>
                CASE o.state WHEN 3 THEN 3 WHEN 4 THEN 4 ELSE 2 END) AS outstanding
        FROM public.github_build_reports r
        JOIN public.app_builds b ON (b.project,b.id)=(r.project,r.build)
        LEFT JOIN public.operations o ON (o.project,o.app,o.id)=(b.project,b.app,b.operation)
    )
    SELECT 'provisioning', count(*) FILTER (WHERE pending),
           count(*) FILTER (WHERE state IN (2,5) AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE state=4), count(*) FILTER (WHERE attempts>1),
           count(*) FILTER (WHERE state=5),
           greatest(0,extract(epoch FROM statement_timestamp()-min(enqueued_at) FILTER (WHERE pending)))::float8
        FROM provisioning
    UNION ALL
    SELECT 'build', count(*) FILTER (WHERE pending),
           count(*) FILTER (WHERE state=2 AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE state=4), count(*) FILTER (WHERE attempts>1),
           0::bigint,
           greatest(0,extract(epoch FROM statement_timestamp()-min(enqueued_at) FILTER (WHERE pending)))::float8
        FROM builds
    UNION ALL
    SELECT 'github_report', count(*) FILTER (WHERE outstanding AND lease_until<=statement_timestamp()),
           count(*) FILTER (WHERE outstanding AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE failed_attempts>0),
           count(*) FILTER (WHERE retry_attempts>0),
           0::bigint,
           greatest(0,extract(epoch FROM statement_timestamp()-min(enqueued_at) FILTER (WHERE outstanding AND lease_until<=statement_timestamp())))::float8
        FROM reports
    UNION ALL
    SELECT 'instance',count(*) FILTER (WHERE pending),
        count(*) FILTER (WHERE outcome IS NULL AND lease_until>statement_timestamp()),
        count(*) FILTER (WHERE outcome='failed'),count(*) FILTER (WHERE attempt>1),0::bigint,
        greatest(0,extract(epoch FROM statement_timestamp()-min(due_at) FILTER (WHERE pending)))::float8
    FROM (SELECT *,outcome IS NULL AND due_at<=statement_timestamp()
        AND (lease_until IS NULL OR lease_until<=statement_timestamp()) AS pending FROM public.instance_jobs) j
    UNION ALL
    SELECT 'mail',count(*) FILTER (WHERE state='queued'),
        count(*) FILTER (WHERE state='sending' AND lease_until>statement_timestamp()),
        count(*) FILTER (WHERE state='failed'),count(*) FILTER (WHERE attempts>1),
        count(*) FILTER (WHERE state='unknown' OR (state='sending' AND lease_until<=statement_timestamp())),
        greatest(0,extract(epoch FROM statement_timestamp()-min(added_at) FILTER (WHERE state='queued')))::float8
    FROM public.mail_delivery
    UNION ALL
    -- These two protocols use a single availability timestamp for both
    -- retry backoff and leases. Count outstanding work, never invent a lease.
    SELECT 'plugin_outbox',count(*),0::bigint,0::bigint,count(*) FILTER (WHERE attempt>1),0::bigint,
        greatest(0,extract(epoch FROM statement_timestamp()-min(created_at)))::float8
    FROM public.plugin_event_outbox
    UNION ALL
    SELECT 'plugin_delivery',count(*) FILTER (WHERE state='pending'),0::bigint,
        count(*) FILTER (WHERE state IN ('rejected','exhausted')),count(*) FILTER (WHERE attempt>1),0::bigint,
        greatest(0,extract(epoch FROM statement_timestamp())-min(occurred_at) FILTER (WHERE state='pending'))::float8
    FROM public.plugin_event_deliveries
    UNION ALL
    SELECT 'plugin_queue',count(*) FILTER (WHERE NOT leased OR available_at<=statement_timestamp()),
        count(*) FILTER (WHERE leased AND available_at>statement_timestamp()),0::bigint,
        count(*) FILTER (WHERE attempt>1),0::bigint,
        greatest(0,extract(epoch FROM statement_timestamp()-min(available_at)))::float8
    FROM public.plugin_queue_messages WHERE payload IS NOT NULL
    UNION ALL
    SELECT 'saas',count(*) FILTER (WHERE state='queued' OR (state='running' AND due_at<=statement_timestamp())),
        count(*) FILTER (WHERE state='running' AND due_at>statement_timestamp()),
        count(*) FILTER (WHERE state='paused'),count(*) FILTER (WHERE attempt>1),0::bigint,
        greatest(0,extract(epoch FROM statement_timestamp()-min(due_at) FILTER (WHERE state IN ('queued','running'))))::float8
    FROM public.saas_installations
$$;
REVOKE ALL ON FUNCTION public.cloud_queue_metrics() FROM PUBLIC;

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
        ORDER BY c.created_at DESC,c.id DESC),'[]')
      INTO page
      FROM (SELECT * FROM public.customer_invitations x WHERE $1 IS NULL OR
            (x.created_at,x.id)<(SELECT previous.created_at,previous.id
                                FROM public.customer_invitations previous WHERE previous.id=$1)
            ORDER BY x.created_at DESC,x.id DESC LIMIT 51) c
      LEFT JOIN public.organizations o ON o.id=c.organization
      CROSS JOIN LATERAL (SELECT CASE WHEN c.provider_cleanup THEN
          public.customer_cleanup_blocker(c,c.provider_instance,c.issuer) END AS blocker) b
      CROSS JOIN LATERAL (SELECT CASE WHEN b.blocker IN ('linked_elsewhere','provider_id_unknown')
          THEN b.blocker ELSE c.cleanup_hold END AS reason) h;
    RETURN jsonb_build_object('items',page #- '{50}','next',
        CASE WHEN jsonb_array_length(page)>50 THEN page->49->>'id' END);
END $function$;
