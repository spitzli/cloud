-- Artifact bytes of the approved plan pinned by the job's offering revision,
-- only while the worker holds the claim of an apply job (runner protocol v2).
CREATE FUNCTION instance_job_artifact(job_id bigint, job_attempt integer) RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT v.artifact FROM public.instance_jobs j
    JOIN public.instances i ON i.id=j.instance
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    JOIN public.saas_plan_versions v ON v.pin=r.plan
    WHERE j.id=$1 AND j.kind='apply' AND public.instance_job_leased($1,$2);
$$;
REVOKE ALL ON FUNCTION instance_job_artifact(bigint,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION instance_job_artifact(bigint,integer) TO spitzli_worker;
