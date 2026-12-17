ALTER TABLE github_build_reports
    ADD COLUMN failed_attempts bigint NOT NULL DEFAULT 0,
    ADD COLUMN retry_attempts bigint NOT NULL DEFAULT 0,
    ADD COLUMN check_retry_pending boolean NOT NULL DEFAULT false,
    ADD COLUMN deployment_retry_pending boolean NOT NULL DEFAULT false;
GRANT UPDATE (failed_attempts, retry_attempts, check_retry_pending, deployment_retry_pending)
    ON github_build_reports TO spitzli_reporter;

CREATE FUNCTION cloud_queue_metrics()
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
$$;
REVOKE ALL ON FUNCTION cloud_queue_metrics() FROM PUBLIC;
