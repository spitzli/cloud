-- Installation-wide provider naming prefixes. Like instance_reserved_slugs,
-- this policy applies at admission only, never to existing instances on delete.
CREATE TABLE instance_reserved_prefixes (
    prefix text PRIMARY KEY CHECK (prefix ~ '^[a-z][a-z0-9-]{0,39}$' AND prefix !~ '^i[0-9]*$')
);
ALTER TABLE instance_reserved_prefixes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON instance_reserved_prefixes FROM PUBLIC;
INSERT INTO instance_reserved_prefixes VALUES ('spitzli-');

CREATE FUNCTION instance_slug_reserved_prefix(candidate text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.instance_reserved_prefixes p WHERE starts_with($1,p.prefix));
$$;
REVOKE ALL ON FUNCTION instance_slug_reserved_prefix(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION instance_slug_reserved_prefix(text) TO spitzli_api;

-- Keep the invitation checks and slug lock from 0067.
CREATE OR REPLACE FUNCTION instance_slug_allowed(candidate text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NOT coalesce($1 ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$' AND substr($1,3,2)<>'--' AND $1 !~ '^i[0-9]+$'
        AND NOT public.instance_slug_reserved_prefix($1)
        AND NOT EXISTS (SELECT 1 FROM public.instance_reserved_slugs s WHERE s.slug=$1),false) THEN
        RETURN false;
    END IF;
    PERFORM public.lock_slug($1);
    RETURN NOT public.customer_slug_held($1);
END $$;

CREATE TABLE instance_delete_resumes (
    job bigint NOT NULL REFERENCES instance_jobs,
    attempt integer NOT NULL,
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (job,attempt)
);
ALTER TABLE instance_delete_resumes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON instance_delete_resumes FROM PUBLIC;

-- A paused delete is still pending with an hourly backoff. Wake that same
-- job without changing its generation, original requester or fencing token.
CREATE FUNCTION operator_resume_instance_delete(instance_id bigint, correlation text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    i public.instances%ROWTYPE;
    j public.instance_jobs%ROWTYPE;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT * INTO i FROM public.instances WHERE id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF i.state<>'deleting' OR i.progress IS DISTINCT FROM 'paused'
       OR i.delete_after IS NULL OR i.delete_after>clock_timestamp()
       OR NOT public.instance_bound(i.project,i.organization) THEN RETURN false; END IF;
    UPDATE public.instance_jobs SET due_at=clock_timestamp(), failures=0
        WHERE instance=$1 AND kind='delete' AND generation=i.desired_generation
          AND outcome IS NULL AND lease_until IS NULL AND failures>0
        RETURNING * INTO j;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.instances SET progress='retrying' WHERE id=$1;
    INSERT INTO public.instance_delete_resumes(job,attempt,staff_issuer,staff_subject,request_id)
        VALUES (j.id,j.attempt,current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'),$2);
    RETURN true;
END $$;
REVOKE ALL ON FUNCTION operator_resume_instance_delete(bigint,text) FROM PUBLIC;
