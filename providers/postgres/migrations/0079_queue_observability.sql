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
        SELECT r.*, r.check_state <> b.state
            OR (o.id IS NOT NULL AND r.deployment_state <>
                CASE o.state WHEN 3 THEN 3 WHEN 4 THEN 4 ELSE 2 END) AS outstanding
        FROM public.github_build_reports r
        JOIN public.app_builds b ON (b.project,b.id)=(r.project,r.build)
        LEFT JOIN public.operations o ON (o.project,o.app,o.id)=(b.project,b.app,b.operation)
    ),
    -- Maylily uses a 2026-01-01 epoch with 22 bits below the millisecond timestamp.
    clock AS (SELECT extract(epoch FROM statement_timestamp()) - 1767225600 AS seconds)
    SELECT 'provisioning', count(*) FILTER (WHERE pending),
           count(*) FILTER (WHERE state IN (2,5) AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE state=4), count(*) FILTER (WHERE attempts>1),
           count(*) FILTER (WHERE state=5),
           greatest(0, (SELECT seconds FROM clock)
               - min(id >> 22) FILTER (WHERE pending)::numeric / 1000)::double precision
        FROM provisioning
    UNION ALL
    SELECT 'build', count(*) FILTER (WHERE pending),
           count(*) FILTER (WHERE state=2 AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE state=4), count(*) FILTER (WHERE attempts>1),
           0::bigint,
           greatest(0, (SELECT seconds FROM clock)
               - min(id >> 22) FILTER (WHERE pending)::numeric / 1000)::double precision
        FROM builds
    UNION ALL
    SELECT 'github_report', count(*) FILTER (WHERE outstanding AND lease_until<=statement_timestamp()),
           count(*) FILTER (WHERE outstanding AND lease_until>statement_timestamp()),
           count(*) FILTER (WHERE failed_attempts>0),
           count(*) FILTER (WHERE retry_attempts>0),
           0::bigint,
           greatest(0, (SELECT seconds FROM clock)
               - min(build >> 22) FILTER (WHERE outstanding AND lease_until<=statement_timestamp())::numeric / 1000)::double precision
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
