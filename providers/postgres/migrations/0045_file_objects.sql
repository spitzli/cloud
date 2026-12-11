-- Only the functions below can access these records through runtime logins.
-- A pending or deleting object continues to consume its declared size.
CREATE TABLE file_objects (
    workspace bigint NOT NULL,
    area bigint NOT NULL,
    id text COLLATE "C" NOT NULL CHECK (id ~ '^[0-9a-f]{32}$'),
    owner_id bigint NOT NULL REFERENCES principals,
    idem_key text NOT NULL CHECK (octet_length(idem_key) BETWEEN 1 AND 128),
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 255 AND name !~ '[[:cntrl:]]'),
    size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 1 AND 67108864),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    state text NOT NULL CHECK (state IN ('writing','committed','deleting','purged')),
    origin text NOT NULL CHECK (origin ~ '^[0-9a-f]{32}$'),
    lease text CHECK (lease ~ '^[0-9a-f]{32}$'),
    lease_until timestamptz,
    due timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    FOREIGN KEY (workspace,area) REFERENCES file_areas (workspace,id),
    PRIMARY KEY (workspace,area,id),
    UNIQUE (workspace,area,owner_id,idem_key),
    CHECK ((lease IS NULL) = (lease_until IS NULL)),
    CHECK ((state = 'committed') = (due IS NULL)),
    CHECK (state <> 'writing' OR lease IS NOT NULL),
    CHECK (state NOT IN ('committed','purged') OR lease IS NULL)
);
CREATE INDEX file_object_due ON file_objects(due) WHERE due IS NOT NULL;
ALTER TABLE file_objects ENABLE ROW LEVEL SECURITY;

CREATE TABLE file_object_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    workspace bigint NOT NULL,
    area bigint NOT NULL,
    object_id text CHECK (object_id ~ '^[0-9a-f]{32}$'),
    actor bigint,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    action text NOT NULL,
    outcome text NOT NULL
);
ALTER TABLE file_object_audit ENABLE ROW LEVEL SECURITY;
CREATE INDEX file_object_audit_scope ON file_object_audit(workspace,area,at);
CREATE INDEX file_object_denials ON file_object_audit(actor,at) WHERE outcome='not_found';

-- Build the exact immutable backend/credential entry required for this area.
-- Return SQL NULL when the installation has not enabled a matching destination.
CREATE FUNCTION file_object_config(a public.file_areas)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('backends',jsonb_build_object(a.backend_instance,
        (b.settings - 'credentials') || jsonb_build_object('credentials',
            jsonb_build_object(a.credential_ref,b.settings->'credentials'->a.credential_ref))))
    FROM public.installation_config i
    CROSS JOIN LATERAL (SELECT i.settings->'file_storage'->'backends'->a.backend_instance AS settings) b
    WHERE i.singleton AND b.settings->>'backend'=a.backend
      AND jsonb_typeof(b.settings->'credentials'->a.credential_ref)='object'
$$;
REVOKE ALL ON FUNCTION file_object_config(public.file_areas) FROM PUBLIC;

CREATE FUNCTION file_object_evidence(w bigint,a bigint,f text,p bigint,r text,op text,result text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF result='not_found' THEN
        PERFORM pg_advisory_xact_lock(39405057,hashint8(p));
        IF (SELECT count(*) FROM (SELECT 1 FROM public.file_object_audit
            WHERE actor=p AND outcome='not_found' AND at>statement_timestamp()-interval '1 minute'
            LIMIT 32) recent)>=32 THEN RETURN; END IF;
    END IF;
    INSERT INTO public.file_object_audit(workspace,area,object_id,actor,request_id,action,outcome)
        VALUES(w,a,f,p,r,op,result);
END
$$;
REVOKE ALL ON FUNCTION file_object_evidence(bigint,bigint,text,bigint,text,text,text) FROM PUBLIC;

-- Read committed plus the workspace authority lock gives admission, commit and
-- revocation a single order. All admissions in an area see prior reservations.
CREATE FUNCTION reserve_file_object(w bigint,a bigint,r text,k text,n text,s bigint,digest text,candidate_id text,candidate_lease text)
RETURNS TABLE(outcome text,id text,name text,size_bytes bigint,sha256 text,backend text,backend_instance text,
              assigned_root text,credential_ref text,managed jsonb,lease text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p bigint := public.workspace_account_principal();
DECLARE placement public.file_areas;
DECLARE obj public.file_objects;
DECLARE total numeric;
DECLARE records bigint;
DECLARE pending bigint;
BEGIN
    IF p IS NULL OR NOT public.lock_owned_workspace(w) THEN
        outcome := 'not_found';
    ELSE
        SELECT fa.* INTO placement FROM public.file_areas fa WHERE fa.workspace=w AND fa.id=a FOR UPDATE;
        IF NOT FOUND THEN outcome := 'not_found'; END IF;
    END IF;
    IF outcome IS NULL THEN
        managed := public.file_object_config(placement);
        SELECT f.* INTO obj FROM public.file_objects f
          WHERE f.workspace=w AND f.area=a AND f.owner_id=p AND f.idem_key=k FOR UPDATE;
        IF obj.state='purged' AND obj.due<=clock_timestamp() THEN
            DELETE FROM public.file_objects f WHERE (f.workspace,f.area,f.id)=(w,a,obj.id);
            obj := NULL;
        END IF;
        IF k IS NULL OR octet_length(k) NOT BETWEEN 1 AND 128 OR k COLLATE "C" !~ '^[!-~]+$'
           OR n IS NULL OR octet_length(n) NOT BETWEEN 1 AND 255 OR n ~ '[[:cntrl:]]'
           OR n<>btrim(n) OR n IN ('.','..') OR strpos(n,'/')>0 OR strpos(n,chr(92))>0
           OR digest IS NULL OR digest !~ '^[0-9a-f]{64}$'
           OR candidate_id IS NULL OR candidate_id !~ '^[0-9a-f]{32}$'
           OR candidate_lease IS NULL OR candidate_lease !~ '^[0-9a-f]{32}$'
           OR s IS NULL OR s NOT BETWEEN 1 AND 67108864 THEN outcome := 'invalid';
        ELSIF managed IS NULL THEN outcome := 'disabled';
        ELSIF obj.id IS NOT NULL THEN
            outcome := CASE WHEN obj.name<>n OR obj.size_bytes<>s OR obj.sha256<>digest THEN 'conflict'
                            WHEN obj.state='committed' THEN 'replay'
                            WHEN obj.state='writing' AND obj.lease_until>clock_timestamp() THEN 'busy'
                            ELSE 'stale' END;
        ELSE
            SELECT coalesce(sum(f.size_bytes) FILTER (WHERE f.state<>'purged'),0), count(*),
                   count(*) FILTER (WHERE f.owner_id=p AND f.state IN ('writing','deleting'))
              INTO total,records,pending FROM public.file_objects f WHERE f.workspace=w AND f.area=a;
            IF total+s>placement.quota_bytes THEN outcome := 'quota';
            ELSIF records>=1024 OR pending>=8 THEN outcome := 'busy';
            ELSE
                INSERT INTO public.file_objects(workspace,area,id,owner_id,idem_key,name,size_bytes,sha256,state,origin,lease,lease_until,due)
                VALUES(w,a,candidate_id,p,k,n,s,digest,'writing',r,
                       candidate_lease,clock_timestamp()+interval '120 seconds',
                       clock_timestamp()+interval '240 seconds')
                RETURNING * INTO obj;
                outcome := 'write';
                lease := obj.lease;
                backend := placement.backend; backend_instance := placement.backend_instance;
                assigned_root := placement.assigned_root; credential_ref := placement.credential_ref;
            END IF;
        END IF;
    END IF;
    IF outcome IN ('write','replay') THEN id := obj.id; name := obj.name; size_bytes := obj.size_bytes; sha256 := obj.sha256; END IF;
    IF outcome <> 'write' THEN managed := NULL; END IF;
    IF p IS NOT NULL THEN PERFORM public.file_object_evidence(w,a,obj.id,p,r,'reserve',outcome); END IF;
    RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION reserve_file_object(bigint,bigint,text,text,text,bigint,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION reserve_file_object(bigint,bigint,text,text,text,bigint,text,text,text) TO spitzli_api;

CREATE FUNCTION access_file_object(w bigint,a bigint,r text,op text,fid text,token text)
RETURNS TABLE(outcome text,id text,name text,size_bytes bigint,sha256 text,backend text,backend_instance text,
              assigned_root text,credential_ref text,managed jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE p bigint := public.workspace_account_principal();
DECLARE placement public.file_areas;
DECLARE obj public.file_objects;
DECLARE mutating boolean := op IN ('commit','abandon','delete');
BEGIN
    IF op IS NULL OR op NOT IN ('list','get','read','check_read','commit','abandon','delete','check_write') THEN
        RAISE EXCEPTION 'invalid file operation';
    END IF;
    IF p IS NULL OR NOT (CASE WHEN mutating THEN public.lock_owned_workspace(w)
                              ELSE public.workspace_is_owner(w) END) THEN outcome := 'not_found';
    ELSE
        SELECT fa.* INTO placement FROM public.file_areas fa WHERE fa.workspace=w AND fa.id=a;
        IF NOT FOUND THEN outcome := 'not_found'; END IF;
    END IF;
    IF outcome IS NULL AND op='list' THEN
        PERFORM public.file_object_evidence(w,a,NULL,p,r,op,'ok');
        RETURN QUERY SELECT 'ok'::text,f.id,f.name,f.size_bytes,f.sha256,NULL::text,NULL::text,NULL::text,NULL::text,NULL::jsonb
            FROM public.file_objects f WHERE f.workspace=w AND f.area=a AND f.state='committed'
            AND (fid IS NULL OR f.id>fid) ORDER BY f.id LIMIT 51;
        RETURN;
    END IF;
    IF outcome IS NULL THEN
        IF mutating THEN
            SELECT f.* INTO obj FROM public.file_objects f WHERE (f.workspace,f.area,f.id)=(w,a,fid) FOR UPDATE;
        ELSE
            SELECT f.* INTO obj FROM public.file_objects f WHERE (f.workspace,f.area,f.id)=(w,a,fid);
        END IF;
        IF obj.id IS NULL THEN outcome := 'not_found';
        ELSIF op IN ('check_write','commit','abandon') THEN
            IF obj.owner_id<>p THEN outcome := 'not_found';
            ELSIF obj.state<>'writing' OR obj.lease IS DISTINCT FROM token OR obj.lease_until<=clock_timestamp()
                THEN outcome := 'stale';
            ELSIF op='commit' THEN
                UPDATE public.file_objects f SET state='committed',lease=NULL,lease_until=NULL,due=NULL
                    WHERE (f.workspace,f.area,f.id)=(w,a,fid);
            ELSIF op='abandon' THEN
                -- Retain the original drain deadline even if the request was cancelled.
                UPDATE public.file_objects f SET state='deleting',lease=NULL,lease_until=NULL WHERE (f.workspace,f.area,f.id)=(w,a,fid);
            END IF;
        ELSIF op='delete' AND obj.state IN ('deleting','purged') THEN
            NULL; -- Idempotent delete, including a retry after the worker purged it.
        ELSIF obj.state<>'committed' THEN outcome := 'not_found';
        ELSIF op='delete' THEN
            UPDATE public.file_objects f SET state='deleting',origin=r,due=clock_timestamp()
                WHERE (f.workspace,f.area,f.id)=(w,a,fid);
        ELSIF op='read' THEN
            managed := public.file_object_config(placement);
            IF managed IS NULL THEN outcome := 'disabled';
            ELSE
                backend := placement.backend; backend_instance := placement.backend_instance;
                assigned_root := placement.assigned_root; credential_ref := placement.credential_ref;
            END IF;
        END IF;
    END IF;
    outcome := coalesce(outcome,'ok');
    IF outcome='ok' THEN id := obj.id; name := obj.name; size_bytes := obj.size_bytes; sha256 := obj.sha256; END IF;
    -- Positive per-chunk rechecks share the admission evidence. Denials are durable.
    IF p IS NOT NULL AND (op NOT IN ('check_write','check_read') OR outcome<>'ok') THEN
        PERFORM public.file_object_evidence(w,a,CASE WHEN fid ~ '^[0-9a-f]{32}$' THEN fid END,p,r,op,outcome);
    END IF;
    RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION access_file_object(bigint,bigint,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access_file_object(bigint,bigint,text,text,text,text) TO spitzli_api;

CREATE FUNCTION claim_file_cleanup(candidate_lease text)
RETURNS TABLE(workspace bigint,area bigint,id text,backend text,backend_instance text,assigned_root text,
              credential_ref text,managed jsonb,lease text,request_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE obj public.file_objects;
DECLARE dest public.file_areas;
BEGIN
    IF candidate_lease IS NULL OR candidate_lease !~ '^[0-9a-f]{32}$' THEN
        RAISE EXCEPTION 'invalid file cleanup lease' USING ERRCODE='invalid_parameter_value';
    END IF;
    -- Expired receipts no longer consume quota. Keep pruning bounded on every poll.
    DELETE FROM public.file_objects f USING (SELECT x.workspace,x.area,x.id FROM public.file_objects x
        WHERE x.state='purged' AND x.due<=clock_timestamp() ORDER BY x.due LIMIT 100
        FOR UPDATE SKIP LOCKED) old
        WHERE (f.workspace,f.area,f.id)=(old.workspace,old.area,old.id);

    SELECT f.* INTO obj FROM public.file_objects f JOIN public.file_areas fa
        ON (fa.workspace,fa.id)=(f.workspace,f.area)
        WHERE f.state IN ('writing','deleting') AND f.due<=clock_timestamp()
          AND public.file_object_config(fa) IS NOT NULL
        ORDER BY f.due LIMIT 1 FOR UPDATE OF f SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT fa.* INTO STRICT dest FROM public.file_areas fa WHERE (fa.workspace,fa.id)=(obj.workspace,obj.area);
    managed := public.file_object_config(dest);
    IF managed IS NULL THEN RETURN; END IF;
    lease := candidate_lease;
    UPDATE public.file_objects f SET state='deleting',lease=claim_file_cleanup.lease,
        lease_until=clock_timestamp()+interval '120 seconds',due=clock_timestamp()+interval '120 seconds',
        attempts=least(attempts,1000000)+1
        WHERE (f.workspace,f.area,f.id)=(obj.workspace,obj.area,obj.id);
    workspace := obj.workspace; area := obj.area; id := obj.id; request_id := obj.origin;
    backend := dest.backend; backend_instance := dest.backend_instance;
    assigned_root := dest.assigned_root; credential_ref := dest.credential_ref;
    PERFORM public.file_object_evidence(workspace,area,id,NULL,request_id,'cleanup_claim','ok');
    RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION claim_file_cleanup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_file_cleanup(text) TO spitzli_worker;

CREATE FUNCTION settle_file_cleanup(w bigint,a bigint,fid text,token text,removed boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE correlation text;
BEGIN
    UPDATE public.file_objects f SET state=CASE WHEN removed THEN 'purged' ELSE 'deleting' END,
        lease=NULL,lease_until=NULL,due=clock_timestamp()+
            CASE WHEN removed THEN interval '10 minutes'
                 ELSE least(300,5*(1<<least(6,attempts-1)))*interval '1 second' END
        WHERE (f.workspace,f.area,f.id)=(w,a,fid) AND f.state='deleting'
          AND f.lease=token AND f.lease_until>clock_timestamp() RETURNING origin INTO correlation;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM public.file_object_evidence(w,a,fid,NULL,correlation,'cleanup',CASE WHEN removed THEN 'purged' ELSE 'retry' END);
    RETURN true;
END
$$;
REVOKE ALL ON FUNCTION settle_file_cleanup(bigint,bigint,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION settle_file_cleanup(bigint,bigint,text,text,boolean) TO spitzli_worker;
