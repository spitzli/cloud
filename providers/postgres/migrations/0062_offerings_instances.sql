-- Offerings and dedicated instances (ADR 0009). Runtime roles have no table
-- grants: SECURITY DEFINER functions bind the caller to the verified session
-- (cloud.issuer/subject/principal, cloud.project), never to request bodies.
-- Migrations 0062-0065 are edited in place until the branch ships: they are
-- in no tag, release or pushed branch and were applied only to disposable
-- sandbox databases. Once shipped, changes need forward migrations.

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
    CHECK ((approved_at IS NULL)=(approval_request_id IS NULL)),
    -- Approval always names a staff identity, never the shared service token.
    CHECK (approved_at IS NULL OR (approved_by_issuer IS NOT NULL AND approved_by_subject IS NOT NULL))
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

-- Catalog decisions by named staff. Activation writes one row per call.
CREATE TABLE offering_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    offering bigint NOT NULL,
    revision integer NOT NULL,
    action text NOT NULL CHECK (action IN ('activate')),
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (offering,revision) REFERENCES offering_revisions
);

CREATE TABLE instance_reserved_slugs (slug text PRIMARY KEY);
INSERT INTO instance_reserved_slugs VALUES ('admin'),('api'),('app'),('auth'),('autoconfig'),('autodiscover'),
    ('billing'),('cdn'),('console'),('docs'),('help'),('imap'),('internal'),('login'),('mail'),('mta-sts'),
    ('ns'),('ns1'),('ns2'),('ns3'),('ns4'),('operator'),('pop'),('root'),('smtp'),('static'),('status'),
    ('support'),('system'),('views'),('wpad'),('www');

CREATE TABLE instances (
    id bigint PRIMARY KEY CHECK (id>0),
    organization bigint NOT NULL REFERENCES cloud_organizations,
    project bigint NOT NULL REFERENCES projects,
    offering bigint NOT NULL,
    revision integer NOT NULL,
    -- Slugs stay taken after deletion so addresses are never reused. Hyphens in
    -- positions 3-4 (xn-- and other reserved IDNA labels) are refused.
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$' AND substr(slug,3,2)<>'--'),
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
ALTER TABLE offering_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_reserved_slugs ENABLE ROW LEVEL SECURITY;
ALTER TABLE instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_secret_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON offerings,offering_revisions,offering_events,instance_reserved_slugs,instances,instance_values,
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

-- Live tenant chain: the instance's project still sits in a workspace owned by
-- the instance's organization. Every instance access checks it and fails closed.
CREATE FUNCTION instance_bound(project_id bigint, org bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.projects p
        JOIN public.workspace_ownership w ON w.workspace=p.organization
        WHERE p.id=$1 AND w.organization=$2);
$$;

-- A project or workspace holding a live instance keeps its owner. Every
-- ownership change (resource transfers) fails with object_in_use.
CREATE FUNCTION block_transfer_with_instances() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE live boolean;
BEGIN
    IF TG_TABLE_NAME='projects' THEN
        live := EXISTS (SELECT 1 FROM public.instances i WHERE i.project=OLD.id AND i.state<>'deleted');
    ELSE
        live := EXISTS (SELECT 1 FROM public.instances i JOIN public.projects p ON p.id=i.project
            WHERE p.organization=OLD.workspace AND i.state<>'deleted');
    END IF;
    IF live THEN
        RAISE EXCEPTION 'Instances keep their project and workspace' USING ERRCODE='object_in_use';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION block_transfer_with_instances() FROM PUBLIC;
CREATE TRIGGER block_transfer_with_instances BEFORE UPDATE OF organization ON projects
    FOR EACH ROW WHEN (OLD.organization IS DISTINCT FROM NEW.organization)
    EXECUTE FUNCTION block_transfer_with_instances();
CREATE TRIGGER block_transfer_with_instances BEFORE UPDATE OF account,organization ON workspace_ownership
    FOR EACH ROW WHEN ((OLD.account,OLD.organization) IS DISTINCT FROM (NEW.account,NEW.organization))
    EXECUTE FUNCTION block_transfer_with_instances();

-- Proposals report the dependency up front (0038 plus live instances).
CREATE OR REPLACE FUNCTION project_is_transferable(project_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    -- A project with workloads or grants needs a separate migration flow to retire source authority.
    SELECT EXISTS (SELECT 1 FROM public.projects p WHERE p.id=$1 AND p.account_managed AND p.reserved=0)
       AND NOT EXISTS (SELECT 1 FROM public.apps a WHERE a.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.project_roles r WHERE r.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.project_action_grants g WHERE g.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.workload_identity_grants g WHERE g.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.mcp_delegation_permissions m WHERE m.project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.personal_workspaces w WHERE w.default_project=$1)
       AND NOT EXISTS (SELECT 1 FROM public.socket_sessions s
           WHERE (s.watch_project=$1 OR s.follow_project=$1) AND s.expires_at>clock_timestamp())
       AND NOT EXISTS (SELECT 1 FROM public.instances i WHERE i.project=$1 AND i.state<>'deleted');
$$;

-- The verified caller's role in an active organization, or NULL.
CREATE FUNCTION instance_caller_role(org bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT m.role FROM public.organization_memberships m
    JOIN public.cloud_organizations o ON o.id=m.organization AND o.archived_at IS NULL
    WHERE m.organization=$1 AND m.principal=public.workspace_account_principal();
$$;

-- The same for writes and reveals, read once: the membership row stays locked
-- FOR SHARE until commit, so a concurrent role change waits for the write.
CREATE FUNCTION instance_locked_role(org bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller_role text;
BEGIN
    SELECT m.role INTO caller_role FROM public.organization_memberships m
        JOIN public.cloud_organizations o ON o.id=m.organization AND o.archived_at IS NULL
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal()
        FOR SHARE OF m;
    RETURN caller_role;
END $$;

-- What the Console needs of a specification: field types, edit and customer
-- reveal policies, generated IDs, tool names and branding. Runner, VM
-- profile, deploy pin, delivery targets, templates and operator policies stay
-- operator-side.
CREATE FUNCTION customer_offering_spec(spec jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('schema',$1->'schema',
        'fields',coalesce((SELECT jsonb_agg(jsonb_build_object('id',f->'id','type',f->'type','secret',f->'secret',
            'edit',f->'edit','reveal',f->'reveal') ORDER BY n) FROM jsonb_array_elements($1->'fields') WITH ORDINALITY x(f,n)),'[]'),
        'generated',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g->'id','reveal',g->'reveal') ORDER BY n)
            FROM jsonb_array_elements($1->'generated') WITH ORDINALITY x(g,n)),'[]'),
        'tools',coalesce((SELECT jsonb_agg(jsonb_build_object('id',t->'id') ORDER BY n)
            FROM jsonb_array_elements($1->'tools') WITH ORDINALITY x(t,n)),'[]'),
        'branding',coalesce($1->'branding','{}'));
$$;

-- User-set entries need the org_admin edit role on a matching field;
-- generated entries must name a generated value of the specification.
-- Any NULL input yields false.
CREATE FUNCTION instance_edit_allowed(spec jsonb, caller_role text, new_values jsonb, fields text[], origins text[])
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(cardinality($4)=cardinality($5) AND jsonb_typeof($3)='object' AND NOT EXISTS (
        SELECT 1 FROM (
            SELECT k AS field,'value' AS kind FROM jsonb_object_keys($3) k
            UNION ALL SELECT f,o FROM unnest($4,$5) AS s(f,o)
        ) w WHERE CASE WHEN w.kind IN ('generate','regenerate')
            THEN NOT EXISTS (SELECT 1 FROM jsonb_array_elements($1->'generated') g WHERE g->>'id'=w.field)
            ELSE coalesce($2,'') NOT IN ('owner','admin') OR NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements($1->'fields') d
                WHERE d->>'id'=w.field AND d->'edit' ? 'org_admin'
                  AND (d->>'secret')::boolean=(w.kind='set'))
        END IS NOT FALSE
    ) AND (SELECT count(DISTINCT f) FROM unnest($4) f)=cardinality($4)
      AND NOT EXISTS (SELECT 1 FROM unnest($4) f WHERE $3 ? f),false);
$$;

-- Slug syntax and the reserved list; uniqueness is the table's constraint.
-- `i<digits>` is the SaaS onboarding fallback (enqueue_saas) and never chosen.
CREATE FUNCTION instance_slug_allowed(candidate text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce($1 ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$' AND substr($1,3,2)<>'--' AND $1 !~ '^i[0-9]+$'
        AND NOT EXISTS (SELECT 1 FROM public.instance_reserved_slugs s WHERE s.slug=$1),false);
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
      AND public.instance_bound(i.project,i.organization)
    ORDER BY 1 LIMIT 1000;
$$;

CREATE FUNCTION instance_project(instance_id bigint, org bigint) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.project FROM public.instances i
    WHERE i.id=$1 AND i.organization=$2 AND public.instance_caller_role($2) IS NOT NULL
      AND public.instance_bound(i.project,i.organization);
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
      AND public.instance_bound(i.project,i.organization)
    ORDER BY i.id LIMIT 51;
$$;

-- Reads and writes below are bound to the project the API authorized.
CREATE FUNCTION read_instance(instance_id bigint)
RETURNS TABLE (id bigint, project bigint, offering text, revision integer, slug text, state text,
    desired_generation bigint, observed_generation bigint, progress text, address text,
    delete_after timestamptz, created_at timestamptz, spec jsonb, entries jsonb, secrets jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.project,o.slug,i.revision,i.slug,i.state,i.desired_generation,i.observed_generation,
        i.progress,i.address,i.delete_after,i.created_at,public.customer_offering_spec(r.spec),
        coalesce((SELECT jsonb_object_agg(v.field,v.value) FROM public.instance_values v WHERE v.instance=i.id),'{}'),
        coalesce((SELECT jsonb_agg(jsonb_build_object('field',s.field,'origin',s.origin,'revision',s.revision,
            'revealed',s.revealed_at IS NOT NULL) ORDER BY s.field) FROM public.instance_secrets s WHERE s.instance=i.id),'[]')
    FROM public.instances i JOIN public.offerings o ON o.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization);
$$;

CREATE FUNCTION lock_instance(instance_id bigint)
RETURNS TABLE (state text, generation bigint, spec jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.state,i.desired_generation,r.spec FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization)
    FOR UPDATE OF i;
$$;

-- Organization owners and admins create instances, in addition to project IAM.
-- Returns 1, NULL (not visible), 0 (slug taken or reserved), -2 (edit not
-- allowed), -4 (the active offering revision changed), -5 (not owner or admin).
CREATE FUNCTION create_instance(instance_id bigint, org bigint, offering_id bigint, offering_revision integer,
    instance_slug text, new_values jsonb, fields text[], key_ids text[], nonces bytea[], ciphertexts bytea[],
    origins text[], correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    caller_role text;
    project_id bigint := nullif(current_setting('cloud.project',true),'')::bigint;
    spec jsonb;
    active integer;
BEGIN
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$2 AND o.archived_at IS NULL FOR SHARE;
    IF NOT FOUND OR caller IS NULL THEN RETURN NULL; END IF;
    -- instance_bound, locked: a concurrent project or workspace transfer waits
    -- for this insert (and then meets block_transfer_with_instances) or wins first.
    PERFORM 1 FROM public.projects p JOIN public.workspace_ownership w ON w.workspace=p.organization
        WHERE p.id=project_id AND w.organization=$2 FOR SHARE OF p,w;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role($2);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    SELECT r.spec,o.active_revision INTO spec,active FROM public.offerings o
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.id=$3 AND o.visibility='catalog' AND r.approved_at IS NOT NULL FOR SHARE OF o;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF active IS DISTINCT FROM $4 THEN RETURN -4; END IF;
    IF public.instance_edit_allowed(spec,caller_role,$6,$7,$11) IS NOT TRUE
        OR EXISTS (SELECT 1 FROM unnest($11) o WHERE coalesce(o NOT IN ('set','generate'),true)) THEN
        RETURN -2;
    END IF;
    IF NOT public.instance_slug_allowed($5) THEN RETURN 0; END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES ($1,$2,project_id,$3,$4,$5,'provisioning',$5||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    PERFORM public.write_instance_entries($1,1,$6,$7,$8,$9,$10,$11,caller,$12);
    PERFORM public.enqueue_instance_job($1,'apply',1,caller,$12);
    RETURN 1;
END $$;

-- Values and secret writes or a regeneration by an organization owner or
-- admin. Returns the new generation, NULL (not visible), -1 (stale), -2 (edit
-- not allowed), -3 (deleting).
CREATE FUNCTION change_instance(instance_id bigint, expected bigint, new_values jsonb, fields text[],
    key_ids text[], nonces bytea[], ciphertexts bytea[], origins text[], correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    caller_role text;
    current public.instances%ROWTYPE;
    spec jsonb;
BEGIN
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(current.organization);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -2; END IF;
    IF current.desired_generation IS DISTINCT FROM $2 THEN RETURN -1; END IF;
    IF current.state IN ('deleting','deleted') THEN RETURN -3; END IF;
    SELECT r.spec INTO STRICT spec FROM public.offering_revisions r
        WHERE (r.offering,r.revision)=(current.offering,current.revision);
    IF public.instance_edit_allowed(spec,caller_role,$3,$4,$8) IS NOT TRUE
        OR EXISTS (SELECT 1 FROM unnest($8) o WHERE coalesce(o NOT IN ('set','regenerate'),true))
        OR coalesce($3='{}'::jsonb AND cardinality($4)=0,true) THEN
        RETURN -2;
    END IF;
    UPDATE public.instances SET desired_generation=desired_generation+1,
        state=CASE WHEN state='ready' THEN 'reconciling' ELSE state END
        WHERE id=$1 RETURNING * INTO current;
    PERFORM public.write_instance_entries($1,current.desired_generation,$3,$4,$5,$6,$7,$8,caller,$9);
    PERFORM public.enqueue_instance_job($1,'apply',current.desired_generation,caller,$9);
    RETURN current.desired_generation;
END $$;

-- Customer reveal per field policy for organization owners and admins. Status:
-- ok, denied, revealed, deleting, missing. The event and reveal-once mark are
-- written here; the caller opens the ciphertext in the same transaction and
-- commits only after that succeeded, so a failed open records and consumes
-- nothing. Executable only by spitzli_reveal.
CREATE FUNCTION reveal_instance_secret(instance_id bigint, field_id text, correlation text)
RETURNS TABLE (status text, key_id text, nonce bytea, ciphertext bytea, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    org bigint;
    instance_state text;
    policy text;
    caller_role text;
    secret public.instance_secrets%ROWTYPE;
BEGIN
    SELECT i.organization,i.state,coalesce(
        (SELECT d->>'reveal' FROM jsonb_array_elements(r.spec->'fields') d WHERE d->>'id'=$2 AND (d->>'secret')::boolean),
        (SELECT g->>'reveal' FROM jsonb_array_elements(r.spec->'generated') g WHERE g->>'id'=$2),'none')
    INTO org,instance_state,policy FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.state<>'deleted' AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_bound(i.project,i.organization)
    FOR SHARE OF i;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    caller_role := public.instance_locked_role(org);
    IF caller_role IS NULL THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    IF caller_role NOT IN ('owner','admin') OR policy NOT IN ('org_admin','org_admin_once') THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    IF instance_state='deleting' THEN
        RETURN QUERY SELECT 'deleting'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    -- The row lock serializes concurrent reveals: the second sees revealed_at.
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

-- Deletion by an organization owner or admin starts after the grace period;
-- until then cancel_instance_delete restores the instance. Returns 1, NULL (not
-- visible), 0 (confirmation mismatch), -3 (already deleting), -5 (not owner or admin).
CREATE FUNCTION delete_instance(instance_id bigint, confirm_slug text, correlation text, grace_seconds integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current public.instances%ROWTYPE;
    caller_role text;
BEGIN
    IF $4 IS NULL OR $4 NOT BETWEEN 0 AND 2592000 THEN
        RAISE EXCEPTION 'Invalid deletion grace period' USING ERRCODE='check_violation';
    END IF;
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(current.organization);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    IF current.state IN ('deleting','deleted') THEN RETURN -3; END IF;
    IF current.slug IS DISTINCT FROM $2 THEN RETURN 0; END IF;
    UPDATE public.instances SET state='deleting',desired_generation=desired_generation+1,
        delete_after=clock_timestamp()+make_interval(secs=>$4) WHERE id=$1 RETURNING * INTO current;
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
        WHERE j.instance=$1 AND j.outcome IS NULL AND (j.lease_until IS NULL OR j.lease_until<clock_timestamp());
    INSERT INTO public.instance_jobs(instance,kind,generation,requested_by,request_id,due_at)
        VALUES ($1,'delete',current.desired_generation,public.workspace_account_principal(),$3,current.delete_after);
    RETURN 1;
END $$;

-- Undo a deletion inside its grace period, before the runner started: the
-- delete job is superseded and a fresh apply restores the instance. Returns the
-- new generation, NULL (not visible), -3 (not deleting or grace over), -5 (not
-- owner or admin).
CREATE FUNCTION cancel_instance_delete(instance_id bigint, correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    current public.instances%ROWTYPE;
    caller_role text;
BEGIN
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(current.organization);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    IF current.state<>'deleting' OR current.delete_after IS NULL OR current.delete_after<=clock_timestamp()
        OR EXISTS (SELECT 1 FROM public.instance_jobs j WHERE j.instance=$1 AND j.kind='delete'
            AND j.outcome IS NULL AND j.attempt>0) THEN
        RETURN -3;
    END IF;
    UPDATE public.instance_jobs j SET outcome='superseded',finished_at=clock_timestamp()
        WHERE j.instance=$1 AND j.kind='delete' AND j.outcome IS NULL;
    UPDATE public.instances SET desired_generation=desired_generation+1,delete_after=NULL,progress=NULL,
        state=CASE WHEN observed_generation>0 THEN 'reconciling' ELSE 'provisioning' END
        WHERE id=$1 RETURNING * INTO current;
    PERFORM public.enqueue_instance_job($1,'apply',current.desired_generation,public.workspace_account_principal(),$2);
    RETURN current.desired_generation;
END $$;

CREATE FUNCTION list_instance_secret_events(instance_id bigint, after_id bigint)
RETURNS TABLE (id bigint, field text, action text, actor bigint, operator boolean, reason text,
    revision bigint, request_id text, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT e.id,e.field,e.action,e.actor,e.staff_subject IS NOT NULL,e.reason,e.revision,e.request_id,e.at
    FROM public.instance_secret_events e JOIN public.instances i ON i.id=e.instance
    WHERE e.instance=$1 AND e.id>$2 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization)
    ORDER BY e.id LIMIT 51;
$$;

-- Ciphertext readers run under their own roles: the API login cannot reach
-- them. spitzli_reveal (api, CLOUD_REVEAL_DSN) runs only the customer reveal,
-- spitzli_operator_reveal (config-serve, CLOUD_OPERATOR_REVEAL_DSN) only the
-- operator reveal; each process refuses a login holding the other role.
DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='spitzli_reveal') THEN
        CREATE ROLE spitzli_reveal NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='spitzli_operator_reveal') THEN
        CREATE ROLE spitzli_operator_reveal NOLOGIN;
    END IF;
END $$;
GRANT USAGE ON SCHEMA public TO spitzli_reveal, spitzli_operator_reveal;
GRANT SELECT ON cloud_schema TO spitzli_reveal, spitzli_operator_reveal;

REVOKE ALL ON FUNCTION instance_bound(bigint,bigint), instance_caller_role(bigint), instance_locked_role(bigint),
    customer_offering_spec(jsonb), instance_edit_allowed(jsonb,text,jsonb,text[],text[]), instance_slug_allowed(text),
    enqueue_instance_job(bigint,text,bigint,bigint,text),
    write_instance_entries(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],bigint,text),
    instance_offering(text), instance_projects(bigint), instance_project(bigint,bigint),
    list_instances(bigint,bigint[],bigint), read_instance(bigint), lock_instance(bigint),
    create_instance(bigint,bigint,bigint,integer,text,jsonb,text[],text[],bytea[],bytea[],text[],text),
    change_instance(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],text),
    reveal_instance_secret(bigint,text,text), delete_instance(bigint,text,text,integer),
    cancel_instance_delete(bigint,text), list_instance_secret_events(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION instance_offering(text), instance_projects(bigint), instance_project(bigint,bigint),
    list_instances(bigint,bigint[],bigint), read_instance(bigint), lock_instance(bigint),
    create_instance(bigint,bigint,bigint,integer,text,jsonb,text[],text[],bytea[],bytea[],text[],text),
    change_instance(bigint,bigint,jsonb,text[],text[],bytea[],bytea[],text[],text),
    delete_instance(bigint,text,text,integer), cancel_instance_delete(bigint,text),
    list_instance_secret_events(bigint,bigint) TO spitzli_api;
GRANT EXECUTE ON FUNCTION reveal_instance_secret(bigint,text,text) TO spitzli_reveal;

-- Operator functions run under the installation configuration role and are
-- granted by installation provisioning, like operator_archive_onboarded_organization.
-- Staff identity comes from cloud.config_staff_issuer/subject; every write
-- needs one (the shared service token has none).
CREATE FUNCTION operator_require_staff() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF nullif(current_setting('cloud.config_staff_issuer',true),'') IS NULL
        OR nullif(current_setting('cloud.config_staff_subject',true),'') IS NULL THEN
        RAISE EXCEPTION 'A named staff identity is required' USING ERRCODE='insufficient_privilege';
    END IF;
END $$;

-- Each ID of a specification with its kind, secrecy and type.
CREATE FUNCTION offering_spec_entries(spec jsonb) RETURNS TABLE (id text, kind text, secret boolean, type text)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT f->>'id','field',coalesce((f->>'secret')::boolean,false),f->>'type'
        FROM jsonb_array_elements(coalesce($1->'fields','[]')) f
    UNION ALL
    SELECT g->>'id','generated',true,'generated' FROM jsonb_array_elements(coalesce($1->'generated','[]')) g;
$$;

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
    PERFORM public.operator_require_staff();
    IF $4 AND EXISTS (SELECT 1 FROM public.offerings WHERE saas_mode) THEN RETURN NULL; END IF;
    new_id := public.next_cloud_id();
    INSERT INTO public.offerings(id,slug,name,visibility,saas_mode,request_id,created_by_issuer,created_by_subject)
        VALUES (new_id,$1,btrim($2),$3,$4,$5,current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'))
        ON CONFLICT DO NOTHING;
    RETURN CASE WHEN FOUND THEN new_id END;
END $$;

-- Returns the new revision, NULL (unknown offering), -1 (unknown plan or engine
-- mismatch) or -2 (an ID changes kind, secrecy or type against an earlier
-- revision: a secret never becomes a plain value).
CREATE FUNCTION operator_add_offering_revision(offering_id bigint, revision_spec jsonb, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE next_revision integer;
BEGIN
    PERFORM public.operator_require_staff();
    PERFORM 1 FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.saas_plan_versions v WHERE v.pin=$2->'deploy'->>'plan'
        AND v.specification->>'engine'=$2->'deploy'->>'engine') THEN RETURN -1; END IF;
    IF EXISTS (SELECT 1 FROM public.offering_revisions r
        CROSS JOIN LATERAL public.offering_spec_entries(r.spec) p
        JOIN public.offering_spec_entries($2) n ON n.id=p.id
        WHERE r.offering=$1 AND (p.kind,p.secret,p.type) IS DISTINCT FROM (n.kind,n.secret,n.type)) THEN
        RETURN -2;
    END IF;
    SELECT coalesce(max(r.revision),0)+1 INTO next_revision FROM public.offering_revisions r WHERE r.offering=$1;
    INSERT INTO public.offering_revisions(offering,revision,schema_version,spec,plan,request_id,
        created_by_issuer,created_by_subject)
        VALUES ($1,next_revision,($2->>'schema')::integer,$2,$2->'deploy'->>'plan',$3,
            current_setting('cloud.config_staff_issuer'),current_setting('cloud.config_staff_subject'));
    RETURN next_revision;
END $$;

-- Approve once and make the revision active; every activation is an
-- offering_events row with the staff identity and request ID. Existing
-- instances keep their revision. A SaaS-mode offering must pin the active SaaS
-- plan and needs the instance keyring; it takes saas_control FOR UPDATE, so it
-- serializes with onboardings (enqueue_saas holds it FOR SHARE) and plan
-- switches. Returns 1, 0 (unknown revision), -1 (pins another plan than the
-- active SaaS plan), -2 (no instance keyring configured).
CREATE FUNCTION operator_activate_offering_revision(offering_id bigint, offering_revision integer,
    correlation text, keyring boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    saas boolean;
    pin text;
    matches boolean;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT o.saas_mode INTO saas FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    SELECT r.plan INTO pin FROM public.offering_revisions r WHERE (r.offering,r.revision)=($1,$2);
    IF saas IS NULL OR pin IS NULL THEN RETURN 0; END IF;
    IF saas THEN
        IF $4 IS NOT TRUE THEN RETURN -2; END IF;
        SELECT c.managed AND c.active=pin INTO matches FROM public.saas_control c WHERE c.singleton FOR UPDATE;
        IF matches IS NOT TRUE THEN RETURN -1; END IF;
    END IF;
    UPDATE public.offering_revisions r SET approved_at=clock_timestamp(),approval_request_id=$3,
        approved_by_issuer=current_setting('cloud.config_staff_issuer'),
        approved_by_subject=current_setting('cloud.config_staff_subject')
        WHERE (r.offering,r.revision)=($1,$2) AND r.approved_at IS NULL;
    UPDATE public.offerings o SET active_revision=$2 WHERE o.id=$1;
    INSERT INTO public.offering_events(offering,revision,action,staff_issuer,staff_subject,request_id)
        VALUES ($1,$2,'activate',current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'),$3);
    RETURN 1;
END $$;

-- Operator break-glass read: needs staff identity, a reason and the field's
-- reveal_with_reason policy. Status: ok, denied, deleting, missing. The event
-- is visible to the customer; the caller commits it only after the
-- ciphertext opened. Executable only by spitzli_operator_reveal.
CREATE FUNCTION operator_reveal_instance_secret(instance_id bigint, field_id text, reveal_reason text, correlation text)
RETURNS TABLE (status text, key_id text, nonce bytea, ciphertext bytea, revision bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    instance_state text;
    policy text;
    secret public.instance_secrets%ROWTYPE;
BEGIN
    SELECT i.state,coalesce(
        (SELECT d->>'operator' FROM jsonb_array_elements(r.spec->'fields') d WHERE d->>'id'=$2 AND (d->>'secret')::boolean),
        (SELECT g->>'operator' FROM jsonb_array_elements(r.spec->'generated') g WHERE g->>'id'=$2),'none')
    INTO instance_state,policy FROM public.instances i
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    WHERE i.id=$1 AND i.state<>'deleted' AND public.instance_bound(i.project,i.organization)
    FOR SHARE OF i;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    IF policy IS DISTINCT FROM 'reveal_with_reason' OR issuer IS NULL OR subject IS NULL
        OR char_length(btrim(coalesce($3,''))) NOT BETWEEN 1 AND 500 THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    IF instance_state='deleting' THEN
        RETURN QUERY SELECT 'deleting'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN;
    END IF;
    SELECT s.* INTO secret FROM public.instance_secrets s WHERE (s.instance,s.field)=($1,$2);
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::bytea,NULL::bytea,NULL::bigint; RETURN; END IF;
    INSERT INTO public.instance_secret_events(instance,field,action,staff_issuer,staff_subject,reason,revision,request_id)
        VALUES ($1,$2,'reveal',issuer,subject,btrim($3),secret.revision,$4);
    RETURN QUERY SELECT 'ok'::text,secret.key_id,secret.nonce,secret.ciphertext,secret.revision;
END $$;

REVOKE ALL ON FUNCTION operator_require_staff(), offering_spec_entries(jsonb), operator_list_offerings(),
    operator_create_offering(text,text,text,boolean,text), operator_add_offering_revision(bigint,jsonb,text),
    operator_activate_offering_revision(bigint,integer,text,boolean),
    operator_reveal_instance_secret(bigint,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_reveal_instance_secret(bigint,text,text,text) TO spitzli_operator_reveal;

-- One owner per onboarding, decided once (replaces 0061 enqueue_saas, still
-- fired by the 0060 saas_onboard trigger). With SaaS provisioning active, an
-- active SaaS-mode offering gets a provisioning instance and no legacy
-- saas_installations job; without one, the legacy job. saas_control stays held
-- FOR SHARE until commit and operator_activate_offering_revision takes it FOR
-- UPDATE, so an activation either precedes this decision or waits for it. The
-- offering revision must pin the active SaaS plan. Generated values are
-- materialized by the instance worker's resolve step.
CREATE OR REPLACE FUNCTION enqueue_saas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    pin text;
    chosen bigint;
    chosen_revision integer;
    spec jsonb;
    revision_plan text;
    new_id bigint;
    candidate text;
BEGIN
    SELECT CASE WHEN managed THEN active ELSE nullif(current_setting('cloud.saas_plan',true),'') END
      INTO STRICT pin FROM public.saas_control WHERE singleton FOR SHARE;
    IF pin IS NULL THEN RETURN NEW; END IF;
    SELECT o.id,o.active_revision,r.spec,r.plan INTO chosen,chosen_revision,spec,revision_plan
        FROM public.offerings o JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.saas_mode AND r.approved_at IS NOT NULL;
    IF NOT FOUND THEN
        INSERT INTO public.saas_installations(organization,plan,request_id)
        VALUES (NEW.organization,pin,current_setting('cloud.saas_request'));
        INSERT INTO public.saas_audit(organization,attempt,state,request_id)
        VALUES (NEW.organization,0,'queued',current_setting('cloud.saas_request'));
        RETURN NEW;
    END IF;
    IF revision_plan IS DISTINCT FROM pin THEN
        RAISE EXCEPTION 'The SaaS offering pins another plan than the active SaaS plan' USING ERRCODE='object_in_use';
    END IF;
    new_id := public.next_cloud_id();
    SELECT o.slug INTO STRICT candidate FROM public.cloud_organizations o WHERE o.id=NEW.organization;
    IF NOT public.instance_slug_allowed(candidate) THEN candidate := 'i'||new_id; END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES (new_id,NEW.organization,NEW.project,chosen,chosen_revision,candidate,'provisioning',
            candidate||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN
        -- Taken by a customer instance meanwhile: the ID-derived slug is unique
        -- and its namespace is reserved (instance_slug_allowed).
        candidate := 'i'||new_id;
        INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
            VALUES (new_id,NEW.organization,NEW.project,chosen,chosen_revision,candidate,'provisioning',
                candidate||'.'||(spec->'target'->>'address_domain'));
    END IF;
    PERFORM public.enqueue_instance_job(new_id,'apply',1,NEW.principal,current_setting('cloud.saas_request'));
    RETURN NEW;
END $$;

-- The onboarding receipt reports whichever owner provisions the organization.
CREATE OR REPLACE FUNCTION onboarding_saas_state(org bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(s.state,(SELECT x.state FROM public.instances x
        WHERE x.organization=r.organization AND x.project=r.project ORDER BY x.id LIMIT 1))
    FROM public.organization_onboardings r
    JOIN public.identities i ON i.principal=r.principal
    JOIN public.cloud_organizations o ON o.id=r.organization
    LEFT JOIN public.saas_installations s ON s.organization=r.organization
    WHERE r.organization=org AND o.archived_at IS NULL
      AND i.issuer=current_setting('cloud.issuer',true)
      AND i.subject=current_setting('cloud.subject',true)
$$;

-- Switching the active SaaS plan away from the pin of the active SaaS-mode
-- offering is refused, like activating such an offering against another plan.
CREATE FUNCTION saas_plan_matches_offering() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NEW.active IS NOT NULL AND EXISTS (SELECT 1 FROM public.offerings o
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.saas_mode AND r.plan<>NEW.active) THEN
        RAISE EXCEPTION 'The SaaS offering pins another plan' USING ERRCODE='object_in_use';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION saas_plan_matches_offering() FROM PUBLIC;
CREATE TRIGGER saas_plan_matches_offering BEFORE UPDATE OF active ON saas_control
    FOR EACH ROW WHEN (NEW.active IS DISTINCT FROM OLD.active)
    EXECUTE FUNCTION saas_plan_matches_offering();
