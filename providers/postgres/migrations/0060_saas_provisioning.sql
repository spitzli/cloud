-- Only a newly admitted organization can create an installation.
CREATE TABLE saas_installations (
    organization bigint PRIMARY KEY REFERENCES organization_onboardings(organization),
    plan text NOT NULL CHECK (plan ~ '^[0-9a-f]{64}$'),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','ready','paused')),
    attempt integer NOT NULL DEFAULT 0,
    due_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX saas_pending ON saas_installations(plan,due_at) WHERE state IN ('queued','running');
CREATE TABLE saas_audit (
    organization bigint NOT NULL REFERENCES saas_installations,
    attempt integer NOT NULL,
    state text NOT NULL,
    request_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE saas_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE saas_audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION enqueue_saas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE pin text := nullif(current_setting('cloud.saas_plan',true),'');
BEGIN
    IF pin IS NOT NULL THEN
        INSERT INTO public.saas_installations(organization,plan,request_id)
        VALUES (NEW.organization,pin,current_setting('cloud.saas_request'));
        INSERT INTO public.saas_audit(organization,attempt,state,request_id)
        VALUES (NEW.organization,0,'queued',current_setting('cloud.saas_request'));
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER saas_onboard AFTER INSERT ON organization_onboardings
    FOR EACH ROW EXECUTE FUNCTION enqueue_saas();

CREATE FUNCTION claim_saas(pin text)
RETURNS TABLE(org bigint, workspace_id bigint, project_id bigint, correlation text, generation integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH candidate AS (
        SELECT s.organization, r.workspace, r.project
        FROM public.saas_installations s
        JOIN public.organization_onboardings r USING (organization)
        JOIN public.cloud_organizations o ON o.id=s.organization
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
        JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
        WHERE o.archived_at IS NULL AND s.plan=pin AND s.state IN ('queued','running')
          AND s.due_at<=clock_timestamp()
        ORDER BY s.due_at,s.organization LIMIT 1 FOR UPDATE OF s SKIP LOCKED
    ), claimed AS (
        UPDATE public.saas_installations s SET state='running', attempt=s.attempt+1,
            due_at=clock_timestamp()+interval '90 seconds'
        FROM candidate c WHERE s.organization=c.organization
        RETURNING s.organization,c.workspace,c.project,s.request_id,s.attempt
    ), logged AS (
        INSERT INTO public.saas_audit(organization,attempt,state,request_id)
        SELECT organization,attempt,'running',request_id FROM claimed
    )
    SELECT * FROM claimed
$$;

CREATE FUNCTION finish_saas(org bigint, generation integer, outcome text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH changed AS (
        UPDATE public.saas_installations s SET state=outcome,
            due_at=clock_timestamp()+make_interval(secs=>least(300,5 * least(s.attempt,60)))
        WHERE s.organization=org AND s.attempt=generation AND s.state='running'
          AND s.due_at>clock_timestamp() AND outcome IN ('ready','queued','paused')
          AND EXISTS (
              SELECT 1 FROM public.organization_onboardings r
              JOIN public.cloud_organizations o ON o.id=r.organization
              JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
              JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
              WHERE r.organization=org AND o.archived_at IS NULL)
        RETURNING s.organization,s.attempt,s.state,s.request_id
    ), logged AS (
        INSERT INTO public.saas_audit(organization,attempt,state,request_id) SELECT * FROM changed
        RETURNING organization
    )
    SELECT EXISTS (SELECT FROM logged)
$$;
REVOKE ALL ON FUNCTION enqueue_saas(), claim_saas(text), finish_saas(bigint,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_saas(text), finish_saas(bigint,integer,text) TO spitzli_worker;

-- Return status only for the verified identity that owns the onboarding receipt.
CREATE FUNCTION onboarding_saas_state(org bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT s.state FROM public.saas_installations s
    JOIN public.organization_onboardings r USING (organization)
    JOIN public.identities i ON i.principal=r.principal
    JOIN public.cloud_organizations o ON o.id=s.organization
    WHERE s.organization=org AND o.archived_at IS NULL
      AND i.issuer=current_setting('cloud.issuer',true)
      AND i.subject=current_setting('cloud.subject',true)
$$;
REVOKE ALL ON FUNCTION onboarding_saas_state(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION onboarding_saas_state(bigint) TO spitzli_api;
