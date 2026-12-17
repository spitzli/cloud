-- Offerings and dedicated instances (ADR 0009). Runtime roles have no table
-- grants: SECURITY DEFINER functions bind the caller to the verified session
-- (cloud.issuer/subject/principal, cloud.project), never to request bodies.

-- IAM catalog v2 (crates/iam/catalog/v2.json): instance permissions.
INSERT INTO iam_permissions (id,kind,position) VALUES
    ('instances.read','workspace',8),('instances.create','workspace',9),('instances.update','workspace',10),
    ('instances.delete','workspace',11),('instances.secrets.reveal','workspace',12);
INSERT INTO iam_role_permissions (role,permission,position)
SELECT r.role,p.permission,r.base+p.ordinal FROM (VALUES
    ('viewer',1,ARRAY['instances.read']),
    ('operator',3,ARRAY['instances.read','instances.update']),
    ('deployer',5,ARRAY['instances.read','instances.create','instances.update','instances.delete','instances.secrets.reveal']),
    ('owner',5,ARRAY['instances.read','instances.create','instances.update','instances.delete','instances.secrets.reveal']),
    ('project.reader',1,ARRAY['instances.read']),
    ('project.deployer',2,ARRAY['instances.read']),
    ('project.admin',5,ARRAY['instances.read','instances.create','instances.update','instances.delete','instances.secrets.reveal'])
) AS r(role,base,permissions)
CROSS JOIN LATERAL unnest(r.permissions) WITH ORDINALITY AS p(permission,ordinal);

-- ponytail: mirrors snowflake::reserve for one ID and holds the clock row
-- until commit; used only by rare operator and onboarding writes.
CREATE FUNCTION next_cloud_id() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE ms bigint; seq integer;
BEGIN
    WITH wall AS (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms)
    UPDATE public.cloud_id_clock SET
        last_ms=CASE WHEN wall.now_ms>last_ms THEN wall.now_ms ELSE last_ms END,
        sequence=CASE WHEN wall.now_ms>last_ms THEN 0 ELSE sequence+1 END
    FROM wall WHERE slot AND (wall.now_ms>last_ms OR sequence<=4094)
    RETURNING last_ms,sequence INTO ms,seq;
    IF NOT FOUND THEN RAISE EXCEPTION 'Cloud ID sequence exhausted' USING ERRCODE='55P03'; END IF;
    RETURN ((ms-1767225600000)<<22)|seq;
END $$;
REVOKE ALL ON FUNCTION next_cloud_id() FROM PUBLIC;

CREATE TABLE offerings (
    id bigint PRIMARY KEY CHECK (id>0),
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    visibility text NOT NULL CHECK (visibility IN ('operator_invite','catalog')),
    saas_mode boolean NOT NULL DEFAULT false,
    active_revision integer,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_by_issuer text,
    created_by_subject text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- SaaS onboarding creates an instance of at most one offering.
CREATE UNIQUE INDEX offerings_one_saas_mode ON offerings (saas_mode) WHERE saas_mode;

CREATE TABLE offering_revisions (
    offering bigint NOT NULL REFERENCES offerings,
    revision integer NOT NULL CHECK (revision>0),
    schema_version integer NOT NULL CHECK (schema_version=1),
    spec jsonb NOT NULL CHECK (jsonb_typeof(spec)='object' AND octet_length(spec::text)<=65536),
    plan text NOT NULL REFERENCES saas_plan_versions,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_by_issuer text,
    created_by_subject text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    approved_by_issuer text,
    approved_by_subject text,
    approved_at timestamptz,
    approval_request_id text CHECK (approval_request_id ~ '^[0-9a-f]{32}$'),
    PRIMARY KEY (offering,revision),
    CHECK (spec->'deploy'->>'plan'=plan AND (spec->>'schema')::integer=schema_version),
    CHECK ((approved_at IS NULL)=(approval_request_id IS NULL))
);
ALTER TABLE offerings ADD FOREIGN KEY (id,active_revision) REFERENCES offering_revisions (offering,revision);

-- The specification is fixed at creation; approval is recorded once.
CREATE FUNCTION offering_revision_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF TG_OP='DELETE' OR OLD.approved_at IS NOT NULL
        OR (OLD.offering,OLD.revision,OLD.schema_version,OLD.spec,OLD.plan,OLD.request_id)
           IS DISTINCT FROM (NEW.offering,NEW.revision,NEW.schema_version,NEW.spec,NEW.plan,NEW.request_id) THEN
        RAISE EXCEPTION 'Offering revisions are immutable' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION offering_revision_immutable() FROM PUBLIC;
CREATE TRIGGER offering_revision_immutable BEFORE UPDATE OR DELETE ON offering_revisions
    FOR EACH ROW EXECUTE FUNCTION offering_revision_immutable();

CREATE TABLE instance_reserved_slugs (slug text PRIMARY KEY);
INSERT INTO instance_reserved_slugs VALUES ('admin'),('api'),('app'),('auth'),('billing'),('cdn'),
    ('console'),('docs'),('help'),('internal'),('login'),('mail'),('operator'),('root'),('static'),
    ('status'),('support'),('system'),('views'),('www');

CREATE TABLE instances (
    id bigint PRIMARY KEY CHECK (id>0),
    organization bigint NOT NULL REFERENCES cloud_organizations,
    project bigint NOT NULL REFERENCES projects,
    offering bigint NOT NULL,
    revision integer NOT NULL,
    -- Slugs stay taken after deletion so addresses are never reused.
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),
    state text NOT NULL CHECK (state IN ('pending','provisioning','ready','reconciling','deleting','deleted','paused')),
    desired_generation bigint NOT NULL DEFAULT 1 CHECK (desired_generation>0),
    observed_generation bigint NOT NULL DEFAULT 0 CHECK (observed_generation BETWEEN 0 AND desired_generation),
    progress text CHECK (progress ~ '^[a-z][a-z0-9_.]{0,63}$'),
    address text NOT NULL CHECK (char_length(address) BETWEEN 4 AND 253),
    delete_after timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (offering,revision) REFERENCES offering_revisions
);
CREATE INDEX instances_organization ON instances (organization,id);
CREATE INDEX instances_project ON instances (project);

CREATE TABLE instance_values (
    instance bigint NOT NULL REFERENCES instances,
    field text NOT NULL CHECK (field ~ '^[a-z][a-z0-9_]{0,62}$'),
    value jsonb NOT NULL CHECK (jsonb_typeof(value) IN ('string','boolean','number') AND octet_length(value::text)<=8192),
    revision bigint NOT NULL CHECK (revision>0),
    PRIMARY KEY (instance,field)
);

-- Only ciphertext. AAD is `instance:<id>|field:<id>|rev:<revision>`,
-- recomputed by the reader, never stored.
CREATE TABLE instance_secrets (
    instance bigint NOT NULL REFERENCES instances,
    field text NOT NULL CHECK (field ~ '^[a-z][a-z0-9_]{0,62}$'),
    key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_-]{1,64}$'),
    nonce bytea NOT NULL CHECK (octet_length(nonce)=12),
    ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 4112),
    origin text NOT NULL CHECK (origin IN ('set','generated')),
    revision bigint NOT NULL CHECK (revision>0),
    revealed_at timestamptz,
    PRIMARY KEY (instance,field)
);

CREATE TABLE instance_secret_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    field text NOT NULL,
    action text NOT NULL CHECK (action IN ('write','generate','reveal','regenerate')),
    actor bigint REFERENCES principals,
    staff_issuer text CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    reason text CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
    revision bigint NOT NULL,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (actor IS NULL OR staff_subject IS NULL),
    CHECK ((staff_subject IS NULL)=(staff_issuer IS NULL) AND (staff_subject IS NULL OR reason IS NOT NULL))
);
CREATE INDEX instance_secret_events_instance ON instance_secret_events (instance,id);

-- Work orders for the instance runner. Never secret material: the worker
-- resolves values at claim time through its own decrypt path.
CREATE TABLE instance_jobs (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    kind text NOT NULL CHECK (kind IN ('apply','delete')),
    generation bigint NOT NULL CHECK (generation>0),
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt>=0),
    due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_until timestamptz,
    requested_by bigint REFERENCES principals,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    outcome text CHECK (outcome IN ('applied','superseded','failed','deleted')),
    finished_at timestamptz,
    UNIQUE (instance,kind,generation),
    CHECK ((outcome IS NULL)=(finished_at IS NULL))
);
CREATE INDEX instance_jobs_due ON instance_jobs (due_at,id) WHERE outcome IS NULL;

ALTER TABLE offerings ENABLE ROW LEVEL SECURITY;
ALTER TABLE offering_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_reserved_slugs ENABLE ROW LEVEL SECURITY;
ALTER TABLE instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_secret_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON offerings,offering_revisions,instance_reserved_slugs,instances,instance_values,
    instance_secrets,instance_secret_events,instance_jobs FROM PUBLIC;

-- Archiving needs every instance of the organization to be deleted. Instance
-- creation holds the organization row FOR SHARE, so this check cannot race it.
CREATE FUNCTION block_archive_with_instances() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.instances i WHERE i.organization=NEW.id AND i.state<>'deleted') THEN
        RAISE EXCEPTION 'Organization still has instances' USING ERRCODE='object_in_use';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION block_archive_with_instances() FROM PUBLIC;
CREATE TRIGGER block_archive_with_instances BEFORE UPDATE OF archived_at ON cloud_organizations
    FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
    EXECUTE FUNCTION block_archive_with_instances();

-- The verified caller's role in an active organization, or NULL.
CREATE FUNCTION instance_caller_role(org bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT m.role FROM public.organization_memberships m
    JOIN public.cloud_organizations o ON o.id=m.organization AND o.archived_at IS NULL
    WHERE m.organization=$1 AND m.principal=public.workspace_account_principal();
$$;

-- User-set entries need the org_admin edit role on a matching field;
-- generated entries must name a generated value of the specification.
CREATE FUNCTION instance_edit_allowed(spec jsonb, caller_role text, new_values jsonb, fields text[], origins text[])
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT cardinality($4)=cardinality($5) AND jsonb_typeof($3)='object' AND NOT EXISTS (
        SELECT 1 FROM (
            SELECT k AS field,'value' AS kind FROM jsonb_object_keys($3) k
            UNION ALL SELECT f,o FROM unnest($4,$5) AS s(f,o)
        ) w WHERE CASE WHEN w.kind IN ('generate','regenerate')
            THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements($1->'generated') g WHERE g->>'id'=w.field)
            ELSE coalesce($2,'') NOT IN ('owner','admin') OR NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements($1->'fields') d
                WHERE d->>'id'=w.field AND d->'edit' ? 'org_admin'
                  AND (d->>'secret')::boolean=(w.kind='set'))
        END
    ) AND (SELECT count(DISTINCT f) FROM unnest($4) f)=cardinality($4)
      AND NOT EXISTS (SELECT 1 FROM unnest($4) f WHERE $3 ? f);
$$;

-- Supersede queued applies no worker holds; a held lease finishes and is fenced by generation.
CREATE FUNCTION enqueue_instance_job(instance_id bigint, job_kind text, job_generation bigint,
    requester bigint, correlation text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
    WHERE j.instance=$1 AND j.kind='apply' AND j.outcome IS NULL
      AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp());
    INSERT INTO public.instance_jobs(instance,kind,generation,requested_by,request_id) VALUES ($1,$2,$3,$4,$5);
$$;

CREATE FUNCTION write_instance_entries(instance_id bigint, generation bigint, new_values jsonb,
    fields text[], key_ids text[], nonces bytea[], ciphertexts bytea[], origins text[],
    actor_id bigint, correlation text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    INSERT INTO public.instance_values(instance,field,value,revision)
        SELECT $1,v.key,v.value,$2 FROM jsonb_each($3) v
        ON CONFLICT (instance,field) DO UPDATE SET value=EXCLUDED.value,revision=EXCLUDED.revision;
    INSERT INTO public.instance_secrets(instance,field,key_id,nonce,ciphertext,origin,revision)
        SELECT $1,f,k,n,c,CASE WHEN o='set' THEN 'set' ELSE 'generated' END,$2 FROM unnest($4,$5,$6,$7,$8) AS s(f,k,n,c,o)
        ON CONFLICT (instance,field) DO UPDATE SET key_id=EXCLUDED.key_id,nonce=EXCLUDED.nonce,
            ciphertext=EXCLUDED.ciphertext,origin=EXCLUDED.origin,revision=EXCLUDED.revision,revealed_at=NULL;
    INSERT INTO public.instance_secret_events(instance,field,action,actor,revision,request_id)
        SELECT $1,f,CASE WHEN o='set' THEN 'write' ELSE o END,$9,$2,$10 FROM unnest($4,$8) AS s(f,o);
$$;

-- Active catalog offering for customer-created instances.
CREATE FUNCTION instance_offering(offering_slug text)
RETURNS TABLE (id bigint, revision integer, spec jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT o.id,r.revision,r.spec FROM public.offerings o
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
    WHERE o.slug=$1 AND o.visibility='catalog' AND r.approved_at IS NOT NULL
      AND public.workspace_account_principal() IS NOT NULL;
$$;

-- Projects of the organization that hold instances; the API authorizes each.
CREATE FUNCTION instance_projects(org bigint) RETURNS TABLE (project bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    -- ponytail: 1000 projects per organization; page when organizations grow beyond.
    SELECT DISTINCT i.project FROM public.instances i
    WHERE i.organization=$1 AND public.instance_caller_role($1) IS NOT NULL
    ORDER BY 1 LIMIT 1000;
$$;

CREATE FUNCTION instance_project(instance_id bigint, org bigint) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.project FROM public.instances i
    WHERE i.id=$1 AND i.organization=$2 AND public.instance_caller_role($2) IS NOT NULL;
$$;

CREATE FUNCTION list_instances(org bigint, visible bigint[], after_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    WHERE i.organization=$1 AND i.project=ANY($2) AND i.id>$3 AND public.instance_caller_role($1) IS NOT NULL
    ORDER BY i.id LIMIT 51;
$$;

-- Reads and writes below are bound to the project the API authorized.
CREATE FUNCTION read_instance(instance_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, spec jsonb, entries jsonb, secrets jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,r.spec,
        coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=i.id),'{}'),
        coalesce((SELECT jsonb_agg(jsonb_build_object('field',s.field,'origin',s.origin,'revision',s.revision,
            'revealed',s.revealed_at IS NOT NULL) ORDER BY s.field) FROM public.instance_secrets s WHERE s.instance=i.id),'[]')
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL;
$$;

CREATE FUNCTION lock_instance(instance_id bigint)
RETURNS TABLE (state text, generation bigint, spec jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.state,i.desired_generation,r.spec FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
    FOR UPDATE OF i;
$$;

-- Returns 1, NULL (not visible), 0 (slug taken or reserved), -2 (edit not allowed).
CREATE FUNCTION create_instance(instance_id bigint, org bigint, offering_id bigint, offering_revision integer,
    instance_slug text, new_values jsonb, fields text[], key_ids text[], nonces bytea[], ciphertexts bytea[],
    origins text[], correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    spec jsonb;
BEGIN
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$2 AND o.archived_at IS NULL FOR SHARE;
    IF NOT FOUND OR public.instance_caller_role($2) IS NULL OR NOT EXISTS (
        SELECT 1 FROM public.projects p JOIN public.workspace_ownership w ON w.workspace=p.organization
        WHERE p.id::text=current_setting('cloud.project',true) AND w.organization=$2) THEN
        RETURN NULL;
    END IF;
    SELECT r.spec INTO spec FROM public.offerings o
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.id=$3 AND r.revision=$4 AND o.visibility='catalog' AND r.approved_at IS NOT NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT public.instance_edit_allowed(spec,public.instance_caller_role($2),$6,$7,$11)
        OR EXISTS (SELECT 1 FROM unnest($11) o WHERE o NOT IN ('set','generate')) THEN
        RETURN -2;
    END IF;
    IF EXISTS (SELECT 1 FROM public.instance_reserved_slugs s WHERE s.slug=$5) THEN RETURN 0; END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES ($1,$2,current_setting('cloud.project')::bigint,$3,$4,$5,'provisioning',
            $5||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    PERFORM public.write_instance_entries($1,1,$6,$7,$8,$9,$10,$11,caller,$12);
    PERFORM public.enqueue_instance_job($1,'apply',1,caller,$12);
    RETURN 1;
END $$;

-- Values and secret writes or a regeneration. Returns the new generation,
-- NULL (not visible), -1 (stale), -2 (edit not allowed), -3 (deleting).
CREATE FUNCTION change_instance(instance_id bigint, expected bigint, new_values jsonb, fields text[],
    key_ids text[], nonces bytea[], ciphertexts bytea[], origins text[], correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    current public.instances%ROWTYPE;
    spec jsonb;
BEGIN
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_caller_role(i.organization) IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF current.desired_generation<>$2 THEN RETURN -1; END IF;
    IF current.state IN ('deleting','deleted') THEN RETURN -3; END IF;
    SELECT r.spec INTO STRICT spec FROM public.offering_revisions r
        WHERE (r.offering,r.revision)=(current.offering,current.revision);
    IF public.instance_caller_role(current.organization) NOT IN ('owner','admin')
        OR NOT public.instance_edit_allowed(spec,public.instance_caller_role(current.organization),$3,$4,$8)
        OR EXISTS (SELECT 1 FROM unnest($8) o WHERE o NOT IN ('set','regenerate'))
        OR (jsonb_typeof($3)='object' AND $3='{}'::jsonb AND cardinality($4)=0) THEN
        RETURN -2;
    END IF;
    UPDATE public.instances SET desired_generation=desired_generation+1,
        state=CASE WHEN state='ready' THEN 'reconciling' ELSE state END
        WHERE id=$1 RETURNING * INTO current;
    PERFORM public.write_instance_entries($1,current.desired_generation,$3,$4,$5,$6,$7,$8,caller,$9);
    PERFORM public.enqueue_instance_job($1,'apply',current.desired_generation,caller,$9);
    RETURN current.desired_generation;
END $$;

-- Customer reveal per field policy. Status: ok, denied, revealed, missing.
CREATE FUNCTION reveal_instance_secret(instance_id bigint, field_id text, correlation text)
RETURNS TABLE (status text, key_id text, nonce bytea, ciphertext bytea, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    org bigint;
    policy text;
    secret public.instance_secrets%ROWTYPE;
BEGIN
    SELECT i.organization,coalesce(
        (SELECT d->>'reveal' FROM jsonb_array_elements(r.spec->'fields') d WHERE d->>'id'=$2 AND (d->>'secret')::boolean),
        (SELECT g->>'reveal' FROM jsonb_array_elements(r.spec->'generated') g WHERE g->>'id'=$2),'none')
    INTO org,policy FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.state<>'deleted' AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    IF policy NOT IN ('org_admin','org_admin_once') OR public.instance_caller_role(org) NOT IN ('owner','admin') THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    SELECT s.* INTO secret FROM public.instance_secrets s WHERE (s.instance,s.field)=($1,$2) FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    IF policy='org_admin_once' AND secret.revealed_at IS NOT NULL THEN
        RETURN QUERY SELECT 'revealed'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    UPDATE public.instance_secrets s SET revealed_at=coalesce(s.revealed_at,clock_timestamp())
        WHERE (s.instance,s.field)=($1,$2);
    INSERT INTO public.instance_secret_events(instance,field,action,actor,revision,request_id)
        VALUES ($1,$2,'reveal',public.workspace_account_principal(),secret.revision,$3);
    RETURN QUERY SELECT 'ok'::text,secret.key_id,secret.nonce,secret.ciphertext,secret.revision;
END $$;

-- Returns 1, NULL (not visible), 0 (confirmation mismatch), -3 (already deleting).
CREATE FUNCTION delete_instance(instance_id bigint, confirm_slug text, correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current public.instances%ROWTYPE;
BEGIN
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_caller_role(i.organization) IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF current.state IN ('deleting','deleted') THEN RETURN -3; END IF;
    IF current.slug IS DISTINCT FROM $2 THEN RETURN 0; END IF;
    -- ponytail: no grace period yet; delete_after is the runner's earliest start.
    UPDATE public.instances SET state='deleting',desired_generation=desired_generation+1,
        delete_after=clock_timestamp() WHERE id=$1 RETURNING * INTO current;
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
        WHERE j.instance=$1 AND j.outcome IS NULL AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp());
    INSERT INTO public.instance_jobs(instance,kind,generation,requested_by,request_id,due_at)
        VALUES ($1,'delete',current.desired_generation,public.workspace_account_principal(),$3,current.delete_after);
    RETURN 1;
END $$;

CREATE FUNCTION list_instance_secret_events(instance_id bigint, after_id bigint)
RETURNS TABLE (id bigint, field text, action text, actor bigint, operator boolean, reason text,
    revision bigint, request_id text, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT e.id,e.field,e.action,e.actor,e.staff_subject IS NOT NULL,e.reason,e.revision,e.request_id,e.at
    FROM public.instance_secret_events e JOIN public.instances i ON i.id=e.instance
    WHERE e.instance=$1 AND e.id>$2 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
    ORDER BY e.id LIMIT 51;
$$;

REVOKE ALL ON FUNCTION instance_caller_role(bigint),
    instance_edit_allowed(jsonb,text,jsonb,text[],text[]),
    enqueue_instance_job(bigint,text,bigint,bigint,text),
    write_instance_entries(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],bigint,text),
    instance_offering(text), instance_projects(bigint), instance_project(bigint,bigint),
    list_instances(bigint,bigint[],bigint), read_instance(bigint), lock_instance(bigint),
    create_instance(bigint,bigint,bigint,integer,text,jsonb,text[],text[],bytea[],bytea[],text[],text),
    change_instance(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],text),
    reveal_instance_secret(bigint,text,text), delete_instance(bigint,text,text),
    list_instance_secret_events(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION instance_offering(text), instance_projects(bigint), instance_project(bigint,bigint),
    list_instances(bigint,bigint[],bigint), read_instance(bigint), lock_instance(bigint),
    create_instance(bigint,bigint,bigint,integer,text,jsonb,text[],text[],bytea[],bytea[],text[],text),
    change_instance(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],text),
    reveal_instance_secret(bigint,text,text), delete_instance(bigint,text,text),
    list_instance_secret_events(bigint,bigint) TO spitzli_api;

-- Operator functions run under the installation configuration role and are
-- granted by installation provisioning, like operator_archive_onboarded_organization.
-- Staff identity comes from cloud.config_staff_issuer/subject.
CREATE FUNCTION operator_list_offerings() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',o.id::text,'slug',o.slug,'name',o.name,
        'visibility',o.visibility,'saasMode',o.saas_mode,'activeRevision',o.active_revision,
        'revisions',(SELECT coalesce(jsonb_agg(jsonb_build_object('revision',r.revision,'plan',r.plan,
            'spec',r.spec,'approved',r.approved_at IS NOT NULL) ORDER BY r.revision),'[]')
            FROM public.offering_revisions r WHERE r.offering=o.id)) ORDER BY o.id),'[]')
    FROM public.offerings o;
$$;

CREATE FUNCTION operator_create_offering(offering_slug text, offering_name text, offering_visibility text,
    offering_saas boolean, correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE new_id bigint;
BEGIN
    IF $4 AND EXISTS (SELECT 1 FROM public.offerings WHERE saas_mode) THEN RETURN NULL; END IF;
    new_id := public.next_cloud_id();
    INSERT INTO public.offerings(id,slug,name,visibility,saas_mode,request_id,created_by_issuer,created_by_subject)
        VALUES (new_id,$1,btrim($2),$3,$4,$5,nullif(current_setting('cloud.config_staff_issuer',true),''),
            nullif(current_setting('cloud.config_staff_subject',true),''))
        ON CONFLICT DO NOTHING;
    RETURN CASE WHEN FOUND THEN new_id END;
END $$;

-- Returns the new revision, NULL (unknown offering) or -1 (unknown plan or engine mismatch).
CREATE FUNCTION operator_add_offering_revision(offering_id bigint, revision_spec jsonb, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE next_revision integer;
BEGIN
    PERFORM 1 FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.saas_plan_versions v WHERE v.pin=$2->'deploy'->>'plan'
        AND v.specification->>'engine'=$2->'deploy'->>'engine') THEN RETURN -1; END IF;
    SELECT coalesce(max(r.revision),0)+1 INTO next_revision FROM public.offering_revisions r WHERE r.offering=$1;
    INSERT INTO public.offering_revisions(offering,revision,schema_version,spec,plan,request_id,
        created_by_issuer,created_by_subject)
        VALUES ($1,next_revision,($2->>'schema')::integer,$2,$2->'deploy'->>'plan',$3,
            nullif(current_setting('cloud.config_staff_issuer',true),''),
            nullif(current_setting('cloud.config_staff_subject',true),''));
    RETURN next_revision;
END $$;

-- Approve once and make the revision active. Existing instances keep their revision.
CREATE FUNCTION operator_activate_offering_revision(offering_id bigint, offering_revision integer, correlation text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM 1 FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    UPDATE public.offering_revisions r SET approved_at=clock_timestamp(),approval_request_id=$3,
        approved_by_issuer=nullif(current_setting('cloud.config_staff_issuer',true),''),
        approved_by_subject=nullif(current_setting('cloud.config_staff_subject',true),'')
        WHERE (r.offering,r.revision)=($1,$2) AND r.approved_at IS NULL;
    UPDATE public.offerings o SET active_revision=$2 WHERE o.id=$1
        AND EXISTS (SELECT 1 FROM public.offering_revisions r WHERE (r.offering,r.revision)=($1,$2));
    RETURN FOUND;
END $$;

-- Operator break-glass read: needs staff identity, a reason and the field's
-- reveal_with_reason policy. The event is visible to the customer.
CREATE FUNCTION operator_reveal_instance_secret(instance_id bigint, field_id text, reveal_reason text, correlation text)
RETURNS TABLE (status text, key_id text, nonce bytea, ciphertext bytea, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    policy text;
    secret public.instance_secrets%ROWTYPE;
BEGIN
    SELECT coalesce(
        (SELECT d->>'operator' FROM jsonb_array_elements(r.spec->'fields') d WHERE d->>'id'=$2 AND (d->>'secret')::boolean),
        (SELECT g->>'operator' FROM jsonb_array_elements(r.spec->'generated') g WHERE g->>'id'=$2),'none')
    INTO policy FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.state<>'deleted';
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    IF policy<>'reveal_with_reason' OR issuer IS NULL OR subject IS NULL
        OR char_length(btrim(coalesce($3,''))) NOT BETWEEN 1 AND 500 THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    SELECT s.* INTO secret FROM public.instance_secrets s WHERE (s.instance,s.field)=($1,$2);
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    INSERT INTO public.instance_secret_events(instance,field,action,staff_issuer,staff_subject,reason,revision,request_id)
        VALUES ($1,$2,'reveal',issuer,subject,btrim($3),secret.revision,$4);
    RETURN QUERY SELECT 'ok'::text,secret.key_id,secret.nonce,secret.ciphertext,secret.revision;
END $$;

REVOKE ALL ON FUNCTION operator_list_offerings(), operator_create_offering(text,text,text,boolean,text),
    operator_add_offering_revision(bigint,jsonb,text), operator_activate_offering_revision(bigint,integer,text),
    operator_reveal_instance_secret(bigint,text,text,text) FROM PUBLIC;

-- Optional SaaS mode: with SaaS provisioning active and an active offering
-- marked for it, an accepted onboarding also creates a provisioning instance.
-- Generated values are materialized by the instance worker's resolve step.
CREATE FUNCTION enqueue_saas_instance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    pin text;
    chosen public.offerings%ROWTYPE;
    spec jsonb;
    new_id bigint;
    candidate text;
BEGIN
    SELECT CASE WHEN managed THEN active ELSE nullif(current_setting('cloud.saas_plan',true),'') END
      INTO STRICT pin FROM public.saas_control WHERE singleton FOR SHARE;
    IF pin IS NULL THEN RETURN NEW; END IF;
    SELECT o.* INTO chosen FROM public.offerings o WHERE o.saas_mode AND o.active_revision IS NOT NULL;
    IF NOT FOUND THEN RETURN NEW; END IF;
    SELECT r.spec INTO STRICT spec FROM public.offering_revisions r
        WHERE (r.offering,r.revision)=(chosen.id,chosen.active_revision) AND r.approved_at IS NOT NULL;
    new_id := public.next_cloud_id();
    SELECT o.slug INTO STRICT candidate FROM public.cloud_organizations o WHERE o.id=NEW.organization;
    IF candidate !~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'
        OR EXISTS (SELECT 1 FROM public.instance_reserved_slugs s WHERE s.slug=candidate)
        OR EXISTS (SELECT 1 FROM public.instances i WHERE i.slug=candidate) THEN
        candidate := 'i'||new_id;
    END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES (new_id,NEW.organization,NEW.project,chosen.id,chosen.active_revision,candidate,'provisioning',
            candidate||'.'||(spec->'target'->>'address_domain'));
    PERFORM public.enqueue_instance_job(new_id,'apply',1,NEW.principal,current_setting('cloud.saas_request'));
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enqueue_saas_instance() FROM PUBLIC;
CREATE TRIGGER saas_onboard_instance AFTER INSERT ON organization_onboardings
    FOR EACH ROW EXECUTE FUNCTION enqueue_saas_instance();
