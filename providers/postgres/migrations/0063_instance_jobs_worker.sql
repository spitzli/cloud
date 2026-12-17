-- Instance runner protocol v2 (ADR 0009). Only spitzli_worker claims and
-- finishes instance jobs, reads ciphertext for a job whose lease it holds and
-- mints one-time value tokens. Resolved values never reach the database.

-- failures counts unsuccessful attempts (202 progress is not a failure);
-- report keeps the runner's non-secret deletion report.
ALTER TABLE instance_jobs
    ADD COLUMN failures integer NOT NULL DEFAULT 0 CHECK (failures>=0),
    ADD COLUMN report jsonb CHECK (report IS NULL OR (jsonb_typeof(report)='object' AND octet_length(report::text)<=1024));

-- One-time tokens for GET /v2/jobs/<job>/values. Only the SHA-256 of the
-- random 32-byte token is stored; it is bound to the job and claim attempt.
CREATE TABLE instance_job_tokens (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
    job bigint NOT NULL REFERENCES instance_jobs,
    attempt integer NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz
);
CREATE INDEX instance_job_tokens_expiry ON instance_job_tokens (expires_at);
ALTER TABLE instance_job_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON instance_job_tokens FROM PUBLIC;

-- The claim of `job_id` at `job_attempt` is still held and still current. The
-- attempt, bumped under the row lock on every claim, is the lease's fencing
-- token; the generation must still be the instance's desired one in an
-- eligible state, so a values change or deletion fences a running apply out of
-- value reads, generation, token minting and token use. The instance must
-- still be bound to its organization (0062 instance_bound).
CREATE FUNCTION instance_job_leased(job_id bigint, job_attempt integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.instance_jobs j JOIN public.instances i ON i.id=j.instance
        WHERE j.id=$1 AND j.attempt=$2 AND j.outcome IS NULL AND j.lease_until>clock_timestamp()
          AND j.generation=i.desired_generation
          AND CASE WHEN j.kind='delete' THEN i.state='deleting' ELSE i.state NOT IN ('deleting','deleted') END
          AND public.instance_bound(i.project,i.organization));
$$;

-- Claim the next due job for the given runner aliases. Applies older than the
-- desired generation or of deleting instances are superseded, never delivered.
-- Deleting instances only get their delete job, after the grace period
-- (delete_after). An apply's lease_until stays set when it ends without a final
-- runner answer (202 progress, lapsed lease, superseded meanwhile): the runner
-- may still be working on it. A delete job waits until every apply of its
-- instance either ended with a final answer (lease_until NULL) or lapsed more
-- than 10 minutes ago. Runners must also cancel and await an in-flight apply
-- before answering a DELETE (protocol v2); this window covers runners that do
-- not. One lease per instance otherwise.
CREATE FUNCTION claim_instance_job(runners text[])
RETURNS TABLE (job bigint, kind text, instance bigint, organization bigint, offering text,
    revision integer, generation bigint, slug text, address text, spec jsonb, artifact_sha256 text,
    attempt integer, request_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE chosen bigint;
BEGIN
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
    WHERE j.id IN (
        SELECT s.id FROM public.instance_jobs s JOIN public.instances i ON i.id=s.instance
        WHERE s.outcome IS NULL AND s.kind='apply'
          AND (s.lease_until IS NULL OR s.lease_until<clock_timestamp())
          AND (s.generation<i.desired_generation OR i.state IN ('deleting','deleted'))
        FOR UPDATE OF s SKIP LOCKED);
    SELECT j.id INTO chosen
    FROM public.instance_jobs j
    JOIN public.instances i ON i.id=j.instance
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    JOIN public.cloud_organizations o ON o.id=i.organization AND o.archived_at IS NULL
    WHERE j.outcome IS NULL AND j.due_at<=clock_timestamp()
      AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp())
      AND j.generation=i.desired_generation
      AND CASE WHEN j.kind='delete' THEN i.state='deleting' AND i.delete_after<=clock_timestamp()
          ELSE i.state NOT IN ('deleting','deleted') END
      AND public.instance_bound(i.project,i.organization)
      AND r.spec->'target'->>'runner'=ANY($1)
      AND NOT EXISTS (SELECT 1 FROM public.instance_jobs other WHERE other.instance=j.instance
          AND other.id<>j.id AND other.outcome IS NULL AND other.lease_until>=clock_timestamp())
      AND (j.kind<>'delete' OR NOT EXISTS (SELECT 1 FROM public.instance_jobs a WHERE a.instance=j.instance
          AND a.kind='apply' AND a.lease_until>clock_timestamp()-interval '10 minutes'))
    ORDER BY j.due_at,j.id LIMIT 1
    FOR UPDATE OF j,i SKIP LOCKED;
    IF chosen IS NULL THEN RETURN; END IF;
    UPDATE public.instance_jobs j SET attempt=j.attempt+1,lease_until=clock_timestamp()+interval '90 seconds'
        WHERE j.id=chosen;
    RETURN QUERY SELECT j.id,j.kind,i.id,i.organization,f.slug,i.revision,j.generation,i.slug,i.address,
        r.spec,v.specification->>'sha256',j.attempt,j.request_id
    FROM public.instance_jobs j JOIN public.instances i ON i.id=j.instance
    JOIN public.offerings f ON f.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    LEFT JOIN public.saas_plan_versions v ON v.pin=r.plan
    WHERE j.id=chosen;
END $$;

-- result: progress (202, runner code; lease extended as the poll delay),
-- ready (apply, echoed generation), deleted (delete, echoed generation and a
-- report of absent parts), retry or paused. Returns false for a stale attempt,
-- an expired lease or an instance no longer bound to its organization. Applies give up after 8 failures or a refusal: a
-- provisioning instance pauses, a previously ready instance stays ready.
-- Delete jobs never close on failure; they slow down to hourly retries. A
-- confirmed deletion wipes the instance's values and ciphertexts; the secret
-- event trail stays.
CREATE FUNCTION finish_instance_job(job_id bigint, job_attempt integer, result text,
    progress_code text, echoed bigint, delete_report jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE
    j public.instance_jobs%ROWTYPE;
    i public.instances%ROWTYPE;
    live boolean;
    give_up boolean;
BEGIN
    -- Lock order instance, then job, like the API's change and delete paths.
    PERFORM 1 FROM public.instances x WHERE x.id=(SELECT s.instance FROM public.instance_jobs s WHERE s.id=$1) FOR UPDATE;
    SELECT * INTO j FROM public.instance_jobs s WHERE s.id=$1 AND s.attempt=$2
        AND s.outcome IS NULL AND s.lease_until>clock_timestamp() FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT * INTO STRICT i FROM public.instances x WHERE x.id=j.instance;
    -- Ownership is checked again under the instance lock (0062 instance_bound).
    IF NOT public.instance_bound(i.project,i.organization) THEN RETURN false; END IF;
    live := j.generation=i.desired_generation
        AND CASE WHEN j.kind='delete' THEN i.state='deleting' ELSE i.state NOT IN ('deleting','deleted') END;

    IF $3='ready' AND j.kind='apply' AND $5=j.generation THEN
        UPDATE public.instance_jobs s SET outcome='applied',finished_at=clock_timestamp(),lease_until=NULL WHERE s.id=j.id;
        IF i.state NOT IN ('deleting','deleted') THEN
            UPDATE public.instances x SET observed_generation=greatest(x.observed_generation,j.generation),
                state=CASE WHEN live THEN 'ready' ELSE x.state END,
                progress=CASE WHEN live THEN 'ready' ELSE x.progress END
            WHERE x.id=i.id;
        END IF;
    ELSIF $3='deleted' AND j.kind='delete' AND live AND $5=j.generation
        AND $6='{"dns":"absent","server":"absent","storage":"absent"}'::jsonb THEN
        UPDATE public.instance_jobs s SET outcome='deleted',finished_at=clock_timestamp(),lease_until=NULL,report=$6
            WHERE s.id=j.id;
        UPDATE public.instances x SET state='deleted',observed_generation=j.generation,progress='deleted'
            WHERE x.id=i.id;
        DELETE FROM public.instance_secrets s WHERE s.instance=i.id;
        DELETE FROM public.instance_values v WHERE v.instance=i.id;
    ELSIF $3 IN ('progress','retry','paused') AND NOT live THEN
        -- Still in progress at the runner: lease_until marks it in flight.
        UPDATE public.instance_jobs s SET outcome='superseded',finished_at=clock_timestamp(),
            lease_until=CASE WHEN $3='progress' THEN clock_timestamp() END
            WHERE s.id=j.id;
    ELSIF $3='progress' AND $4 IN ('accepted','server','network','dns','storage','deploy','health',
        'dns_removal','server_removal','storage_removal') THEN
        UPDATE public.instance_jobs s SET lease_until=clock_timestamp()+interval '3 seconds',
            due_at=clock_timestamp()+interval '3 seconds' WHERE s.id=j.id;
        UPDATE public.instances x SET progress=$4 WHERE x.id=i.id;
    ELSIF $3 IN ('retry','paused') THEN
        give_up := $3='paused' OR j.failures+1>=8;
        IF j.kind='delete' THEN
            UPDATE public.instance_jobs s SET failures=s.failures+1,lease_until=NULL,
                due_at=clock_timestamp()+CASE WHEN give_up THEN interval '1 hour'
                    ELSE make_interval(secs=>least(300,5*least(s.failures+1,60))) END
                WHERE s.id=j.id;
            UPDATE public.instances x SET progress=CASE WHEN give_up THEN 'paused' ELSE 'retrying' END WHERE x.id=i.id;
        ELSIF give_up THEN
            UPDATE public.instance_jobs s SET failures=s.failures+1,outcome='failed',finished_at=clock_timestamp(),
                lease_until=NULL WHERE s.id=j.id;
            UPDATE public.instances x SET state=CASE WHEN x.observed_generation>0 THEN 'ready' ELSE 'paused' END,
                progress=CASE WHEN x.observed_generation>0 THEN 'reconcile_failed' ELSE 'paused' END
                WHERE x.id=i.id;
        ELSE
            UPDATE public.instance_jobs s SET failures=s.failures+1,lease_until=NULL,
                due_at=clock_timestamp()+make_interval(secs=>least(300,5*least(s.failures+1,60))) WHERE s.id=j.id;
            UPDATE public.instances x SET state=CASE WHEN x.observed_generation>0 THEN 'ready' ELSE x.state END,
                progress='retrying' WHERE x.id=i.id;
        END IF;
    ELSE
        RAISE EXCEPTION 'Invalid instance job result' USING ERRCODE='check_violation';
    END IF;
    RETURN true;
END $$;

-- Non-secret values and ciphertexts for the job's instance, only while its
-- claim is held and current. The worker reads both in one REPEATABLE READ
-- snapshot, so they belong to one generation.
CREATE FUNCTION instance_job_entries(job_id bigint, job_attempt integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=j.instance),'{}')
    FROM public.instance_jobs j WHERE j.id=$1 AND j.kind='apply' AND public.instance_job_leased($1,$2);
$$;

CREATE FUNCTION instance_job_secrets(job_id bigint, job_attempt integer)
RETURNS TABLE (field text, key_id text, nonce bytea, ciphertext bytea, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT s.field,s.key_id,s.nonce,s.ciphertext,s.revision
    FROM public.instance_jobs j JOIN public.instance_secrets s ON s.instance=j.instance
    WHERE j.id=$1 AND j.kind='apply' AND public.instance_job_leased($1,$2) ORDER BY s.field;
$$;

-- Generated values missing for SaaS-created instances, sealed by the worker
-- with AAD revision = job generation. Existing values are kept.
CREATE FUNCTION store_instance_generated(job_id bigint, job_attempt integer, fields text[],
    key_ids text[], nonces bytea[], ciphertexts bytea[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE
    j public.instance_jobs%ROWTYPE;
    offering_spec jsonb;
BEGIN
    SELECT * INTO j FROM public.instance_jobs s WHERE s.id=$1 AND s.kind='apply'
        AND public.instance_job_leased($1,$2);
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT r.spec INTO STRICT offering_spec FROM public.instances i
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision) WHERE i.id=j.instance;
    IF cardinality($3)<>cardinality($4) OR cardinality($3)<>cardinality($5) OR cardinality($3)<>cardinality($6)
        OR EXISTS (SELECT 1 FROM unnest($3) f WHERE NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(offering_spec->'generated') g WHERE g->>'id'=f)) THEN
        RAISE EXCEPTION 'Not a generated value of the offering' USING ERRCODE='check_violation';
    END IF;
    WITH stored AS (
        INSERT INTO public.instance_secrets(instance,field,key_id,nonce,ciphertext,origin,revision)
        SELECT j.instance,f,k,n,c,'generated',j.generation FROM unnest($3,$4,$5,$6) AS s(f,k,n,c)
        ON CONFLICT (instance,field) DO NOTHING
        RETURNING field
    )
    INSERT INTO public.instance_secret_events(instance,field,action,revision,request_id)
        SELECT j.instance,stored.field,'generate',j.generation,j.request_id FROM stored;
    RETURN true;
END $$;

-- Mint a token hash for the held claim of an apply job; valid for 5 minutes.
CREATE FUNCTION mint_instance_job_token(job_id bigint, job_attempt integer, digest bytea) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    DELETE FROM public.instance_job_tokens t WHERE t.expires_at<clock_timestamp()-interval '1 day';
    INSERT INTO public.instance_job_tokens(token_hash,job,attempt,expires_at)
        SELECT $3,j.id,j.attempt,clock_timestamp()+interval '5 minutes' FROM public.instance_jobs j
        WHERE j.id=$1 AND j.kind='apply' AND public.instance_job_leased($1,$2);
    RETURN FOUND;
END $$;

-- Consume once: ok, consumed (already used) or invalid (unknown, other job,
-- expired or the claim it was minted for is gone).
CREATE FUNCTION consume_instance_job_token(job_id bigint, digest bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    UPDATE public.instance_job_tokens t SET consumed_at=clock_timestamp()
        WHERE t.token_hash=$2 AND t.job=$1 AND t.consumed_at IS NULL AND t.expires_at>clock_timestamp()
          AND public.instance_job_leased(t.job,t.attempt);
    IF FOUND THEN RETURN 'ok'; END IF;
    IF EXISTS (SELECT 1 FROM public.instance_job_tokens t WHERE t.token_hash=$2 AND t.job=$1
        AND t.consumed_at IS NOT NULL) THEN RETURN 'consumed'; END IF;
    RETURN 'invalid';
END $$;

REVOKE ALL ON FUNCTION instance_job_leased(bigint,integer), claim_instance_job(text[]),
    finish_instance_job(bigint,integer,text,text,bigint,jsonb), instance_job_entries(bigint,integer),
    instance_job_secrets(bigint,integer), store_instance_generated(bigint,integer,text[],text[],bytea[],bytea[]),
    mint_instance_job_token(bigint,integer,bytea), consume_instance_job_token(bigint,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_instance_job(text[]),
    finish_instance_job(bigint,integer,text,text,bigint,jsonb), instance_job_entries(bigint,integer),
    instance_job_secrets(bigint,integer), store_instance_generated(bigint,integer,text[],text[],bytea[],bytea[]),
    mint_instance_job_token(bigint,integer,bytea), consume_instance_job_token(bigint,bytea) TO spitzli_worker;
