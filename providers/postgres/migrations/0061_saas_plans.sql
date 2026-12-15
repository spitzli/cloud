CREATE TABLE saas_plan_versions (
    pin text PRIMARY KEY CHECK (pin ~ '^[0-9a-f]{64}$'),
    specification jsonb NOT NULL,
    artifact bytea NOT NULL CHECK (octet_length(artifact) BETWEEN 1 AND 16777216),
    CHECK (specification->>'sha256' IS NOT NULL AND specification->>'sha256'=encode(sha256(artifact),'hex'))
);
CREATE TABLE saas_control (
    singleton boolean PRIMARY KEY CHECK (singleton),
    revision bigint NOT NULL,
    managed boolean NOT NULL,
    active text REFERENCES saas_plan_versions,
    last_import text REFERENCES saas_plan_versions
);
INSERT INTO saas_control VALUES (true,0,false,NULL,NULL);
CREATE TABLE saas_plan_audit (
    revision bigint PRIMARY KEY,
    action text NOT NULL,
    pin text REFERENCES saas_plan_versions,
    actor name NOT NULL DEFAULT session_user,
    issuer text,
    subject text,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE saas_plan_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_plan_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION read_saas_control() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('revision',c.revision,'managed',c.managed,'active',c.active,
        'plans',coalesce((SELECT jsonb_object_agg(v.pin,v.specification) FROM public.saas_plan_versions v),'{}'::jsonb))
    FROM public.saas_control c WHERE singleton
$$;

CREATE FUNCTION change_saas_control(expected bigint, operation text, target text,
    spec jsonb, bundle bytea, correlation text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_row public.saas_control%ROWTYPE;
BEGIN
    SELECT * INTO STRICT current_row FROM public.saas_control WHERE singleton FOR UPDATE;
    IF operation='file' THEN
        IF current_row.last_import=target THEN RETURN public.read_saas_control(); END IF;
        IF current_row.managed AND (current_row.last_import IS NULL OR current_row.active IS DISTINCT FROM current_row.last_import)
            AND current_row.active IS DISTINCT FROM target THEN RETURN NULL; END IF;
    ELSIF expected IS DISTINCT FROM current_row.revision THEN RETURN NULL;
    END IF;
    IF operation IN ('stage','file') THEN
        IF bundle IS NULL THEN
            SELECT v.artifact INTO STRICT bundle FROM public.saas_plan_versions v
            WHERE v.specification->>'sha256'=spec->>'sha256' LIMIT 1;
        END IF;
        INSERT INTO public.saas_plan_versions VALUES (target,spec,bundle) ON CONFLICT DO NOTHING;
        IF NOT EXISTS (SELECT FROM public.saas_plan_versions WHERE pin=target AND specification=spec AND artifact=bundle)
            THEN RAISE EXCEPTION 'SaaS plan mismatch'; END IF;
    ELSIF operation='activate' THEN
        IF NOT EXISTS (SELECT FROM public.saas_plan_versions WHERE pin=target) THEN RETURN NULL; END IF;
    ELSIF operation IS DISTINCT FROM 'disable' OR target IS NOT NULL THEN
        RAISE EXCEPTION 'Invalid SaaS operation';
    END IF;
    UPDATE public.saas_control SET revision=revision+1,managed=managed OR operation<>'stage',
        active=CASE WHEN operation='stage' THEN active ELSE target END,
        last_import=CASE WHEN operation='file' THEN target ELSE last_import END WHERE singleton;
    INSERT INTO public.saas_plan_audit(revision,action,pin,issuer,subject,request_id)
        VALUES (current_row.revision+1,operation,target,
            nullif(current_setting('cloud.config_staff_issuer',true),''),
            nullif(current_setting('cloud.config_staff_subject',true),''),correlation);
    RETURN public.read_saas_control();
END $$;

CREATE OR REPLACE FUNCTION enqueue_saas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE pin text;
BEGIN
    SELECT CASE WHEN managed THEN active ELSE nullif(current_setting('cloud.saas_plan',true),'') END
      INTO STRICT pin FROM public.saas_control WHERE singleton FOR SHARE;
    IF pin IS NOT NULL THEN
        INSERT INTO public.saas_installations(organization,plan,request_id)
        VALUES (NEW.organization,pin,current_setting('cloud.saas_request'));
        INSERT INTO public.saas_audit(organization,attempt,state,request_id)
        VALUES (NEW.organization,0,'queued',current_setting('cloud.saas_request'));
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION due_saas_plan(runners text[]) RETURNS TABLE(pin text,spec jsonb,bundle bytea)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT v.pin,v.specification,v.artifact FROM public.saas_installations s
    JOIN public.saas_plan_versions v ON v.pin=s.plan
    JOIN public.organization_onboardings r USING (organization)
    JOIN public.cloud_organizations o ON o.id=r.organization AND o.archived_at IS NULL
    JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
    JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
    WHERE s.state IN ('queued','running') AND s.due_at<=clock_timestamp()
      AND coalesce(v.specification->>'runner','default')=ANY(runners)
    ORDER BY s.due_at,s.organization LIMIT 1
$$;
REVOKE ALL ON FUNCTION read_saas_control(),change_saas_control(bigint,text,text,jsonb,bytea,text),due_saas_plan(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_saas_plan(text[]) TO spitzli_worker;
