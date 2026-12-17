-- Database viewer (ADR 0010): per-instance grants, one-time tickets and
-- sessions for the viewer plugin's own origin <instance>.views.<domain>.
-- Never for SaaS-mode offerings. Runtime roles have no table grants; the
-- SECURITY DEFINER functions bind callers to the verified session or staff
-- identity, never to request bodies.

-- IAM catalog v3 (crates/iam/catalog/v3.json): open the viewer of an instance.
INSERT INTO iam_permissions (id,kind,position)
    SELECT 'instances.viewer.open','workspace',max(position)+1 FROM iam_permissions;
INSERT INTO iam_role_permissions (role,permission,position)
    SELECT p.role,'instances.viewer.open',max(p.position)+1 FROM iam_role_permissions p
    WHERE p.role IN ('deployer','owner','project.admin') GROUP BY p.role;

CREATE FUNCTION offering_spec_has_viewer(spec jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce($1->'tools','[]')) t WHERE t->>'id'='database-viewer');
$$;

-- Hard ban: a SaaS-mode offering never carries the database viewer, whichever
-- path writes the revision. The mode of an offering never changes once
-- created, in either direction, so no revision changes sides. Existing rows
-- are left alone; instance_viewer_enabled refuses them at runtime.
CREATE FUNCTION refuse_saas_viewer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.offering_spec_has_viewer(NEW.spec)
        AND EXISTS (SELECT 1 FROM public.offerings o WHERE o.id=NEW.offering AND o.saas_mode) THEN
        RAISE EXCEPTION 'SaaS-mode offerings cannot include the database viewer' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE FUNCTION refuse_saas_mode_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    RAISE EXCEPTION 'The SaaS mode of an offering cannot change' USING ERRCODE='check_violation';
END $$;
REVOKE ALL ON FUNCTION refuse_saas_viewer(), refuse_saas_mode_change() FROM PUBLIC;
CREATE TRIGGER refuse_saas_viewer BEFORE INSERT OR UPDATE OF spec,offering ON offering_revisions
    FOR EACH ROW EXECUTE FUNCTION refuse_saas_viewer();
CREATE TRIGGER refuse_saas_mode_change BEFORE UPDATE OF saas_mode ON offerings
    FOR EACH ROW WHEN (NEW.saas_mode IS DISTINCT FROM OLD.saas_mode) EXECUTE FUNCTION refuse_saas_mode_change();

-- 0062 plus -3: activating a SaaS-mode revision that includes the database
-- viewer (a revision written before this migration).
CREATE OR REPLACE FUNCTION operator_activate_offering_revision(offering_id bigint, offering_revision integer,
    correlation text, keyring boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    saas boolean;
    pin text;
    viewer boolean;
    matches boolean;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT o.saas_mode INTO saas FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    SELECT r.plan,public.offering_spec_has_viewer(r.spec) INTO pin,viewer
        FROM public.offering_revisions r WHERE (r.offering,r.revision)=($1,$2);
    IF saas IS NULL OR pin IS NULL THEN RETURN 0; END IF;
    IF saas THEN
        IF viewer THEN RETURN -3; END IF;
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

-- 0063 plus `viewer`: the instance's offering may open database-viewer
-- tunnels (not SaaS mode, the tool in the revision). The runner keeps it in
-- its record and refuses tunnels without it.
DROP FUNCTION claim_instance_job(text[]);
CREATE FUNCTION claim_instance_job(runners text[])
RETURNS TABLE (job bigint, kind text, instance bigint, organization bigint, offering text,
    revision integer, generation bigint, slug text, address text, spec jsonb, artifact_sha256 text,
    attempt integer, request_id text, viewer boolean)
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
        r.spec,v.specification->>'sha256',j.attempt,j.request_id,
        NOT f.saas_mode AND public.offering_spec_has_viewer(r.spec)
    FROM public.instance_jobs j JOIN public.instances i ON i.id=j.instance
    JOIN public.offerings f ON f.id=i.offering
    JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
    LEFT JOIN public.saas_plan_versions v ON v.pin=r.plan
    WHERE j.id=chosen;
END $$;
REVOKE ALL ON FUNCTION claim_instance_job(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_instance_job(text[]) TO spitzli_worker;

-- 0062 plus -3: the specification includes the database viewer and the
-- offering uses SaaS mode.
CREATE OR REPLACE FUNCTION operator_add_offering_revision(offering_id bigint, revision_spec jsonb, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    next_revision integer;
    saas boolean;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT o.saas_mode INTO saas FROM public.offerings o WHERE o.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF saas AND public.offering_spec_has_viewer($2) THEN RETURN -3; END IF;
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

-- Operators reach a customer's viewer only while the organization allows it.
ALTER TABLE instances ADD COLUMN viewer_operator_access boolean NOT NULL DEFAULT false;

-- A customer grant names the member's principal and lasts until revoked; an
-- operator grant names the staff identity, always carries a reason and
-- expires after at most 8 hours. A grant revoked by someone else (an
-- organization owner or admin) stays `blocked`: no new grant for that member
-- or staff identity until an owner or admin lifts the block.
CREATE TABLE instance_viewer_grants (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    principal bigint REFERENCES principals,
    staff_issuer text CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    reason text CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz,
    revoked_at timestamptz,
    revoked_by bigint REFERENCES principals,
    blocked boolean NOT NULL DEFAULT false,
    CHECK ((principal IS NULL) <> (staff_subject IS NULL)),
    CHECK ((staff_subject IS NULL)=(staff_issuer IS NULL)),
    CHECK (staff_subject IS NULL OR (reason IS NOT NULL AND expires_at IS NOT NULL
        AND expires_at<=created_at+interval '8 hours')),
    CHECK (NOT blocked OR revoked_at IS NOT NULL)
);
CREATE UNIQUE INDEX instance_viewer_grants_member ON instance_viewer_grants (instance,principal)
    WHERE revoked_at IS NULL AND principal IS NOT NULL;
CREATE UNIQUE INDEX instance_viewer_grants_staff ON instance_viewer_grants (instance,staff_issuer,staff_subject)
    WHERE revoked_at IS NULL AND staff_subject IS NOT NULL;
CREATE INDEX instance_viewer_grants_blocked ON instance_viewer_grants (instance) WHERE blocked;

-- Only SHA-256 hashes of the random 32-byte ticket and session tokens are stored.
-- A ticket lives 60 seconds, opens once and only at its view origin.
CREATE TABLE instance_viewer_tickets (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
    grant_id bigint NOT NULL REFERENCES instance_viewer_grants,
    origin text NOT NULL CHECK (origin ~ '^https://[0-9]+\.[a-z0-9.-]+(:[0-9]{1,5})?$' AND char_length(origin)<=300),
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz
);
CREATE INDEX instance_viewer_tickets_expiry ON instance_viewer_tickets (expires_at);

-- Sessions end after 1 hour at the latest (an operator session also with its
-- grant); the plugin re-admits every 30 s.
CREATE TABLE instance_viewer_sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
    grant_id bigint NOT NULL REFERENCES instance_viewer_grants,
    origin text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL CHECK (expires_at<=created_at+interval '1 hour'),
    ended_at timestamptz
);
CREATE INDEX instance_viewer_sessions_grant ON instance_viewer_sessions (grant_id);
CREATE INDEX instance_viewer_sessions_expiry ON instance_viewer_sessions (expires_at);

-- Customer-visible trail: who allowed, granted (every request), revoked,
-- unblocked or opened, when and why.
CREATE TABLE instance_viewer_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    action text NOT NULL CHECK (action IN ('approve','withdraw','grant','revoke','unblock','open',
        'grant_no_mfa','grant_disabled','grant_not_approved','grant_blocked','grant_invalid_reason','ticket_expired')),
    grant_id bigint REFERENCES instance_viewer_grants,
    actor bigint REFERENCES principals,
    staff_issuer text CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    reason text CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (actor IS NULL OR staff_subject IS NULL),
    CHECK ((staff_subject IS NULL)=(staff_issuer IS NULL))
);
CREATE INDEX instance_viewer_events_instance ON instance_viewer_events (instance,id);

ALTER TABLE instance_viewer_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_viewer_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_viewer_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_viewer_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON instance_viewer_grants,instance_viewer_tickets,instance_viewer_sessions,instance_viewer_events FROM PUBLIC;

-- The instance offers the viewer now: not a SaaS-mode offering, the tool in its
-- revision, running, organization active and the tenant chain intact.
CREATE FUNCTION instance_viewer_enabled(instance_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.instances i
        JOIN public.offerings o ON o.id=i.offering
        JOIN public.offering_revisions r ON (r.offering,r.revision)=(i.offering,i.revision)
        JOIN public.cloud_organizations c ON c.id=i.organization AND c.archived_at IS NULL
        WHERE i.id=$1 AND NOT o.saas_mode AND public.offering_spec_has_viewer(r.spec)
          AND i.state IN ('ready','reconciling') AND public.instance_bound(i.project,i.organization));
$$;

-- An open grant still admits: unexpired, viewer enabled; operator grants need
-- the organization's approval, customer grants a current membership.
CREATE FUNCTION instance_viewer_admissible(grant_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.instance_viewer_grants g JOIN public.instances i ON i.id=g.instance
        WHERE g.id=$1 AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())
          AND public.instance_viewer_enabled(i.id)
          AND CASE WHEN g.staff_subject IS NOT NULL THEN i.viewer_operator_access
              ELSE EXISTS (SELECT 1 FROM public.organization_memberships m
                  WHERE m.organization=i.organization AND m.principal=g.principal) END);
$$;

-- Status, operator access, open grants and blocks. The event trail is paged
-- separately (list_instance_viewer_events).
CREATE FUNCTION instance_viewer_detail(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('enabled',public.instance_viewer_enabled(i.id),
        'operatorAccess',i.viewer_operator_access,
        'grants',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id::text,'principal',g.principal::text,
            'operator',g.staff_subject IS NOT NULL,'staffSubject',g.staff_subject,'reason',g.reason,
            'createdAt',extract(epoch FROM g.created_at)::bigint,
            'expiresAt',extract(epoch FROM g.expires_at)::bigint) ORDER BY g.id)
            FROM public.instance_viewer_grants g WHERE g.instance=i.id AND g.revoked_at IS NULL
              AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())),'[]'),
        'blocks',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id::text,'principal',g.principal::text,
            'operator',g.staff_subject IS NOT NULL,'staffSubject',g.staff_subject,
            'revokedBy',g.revoked_by::text,'revokedAt',extract(epoch FROM g.revoked_at)::bigint) ORDER BY g.id)
            FROM public.instance_viewer_grants g WHERE g.instance=i.id AND g.blocked),'[]'))
    FROM public.instances i WHERE i.id=$1;
$$;

-- Insert a 60-second ticket for a grant; expired tickets and sessions are pruned here.
CREATE FUNCTION issue_instance_viewer_ticket(grant_id bigint, ticket bytea, view_origin text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    DELETE FROM public.instance_viewer_tickets t WHERE t.expires_at<clock_timestamp()-interval '1 hour';
    DELETE FROM public.instance_viewer_sessions s WHERE s.expires_at<clock_timestamp()-interval '1 day';
    INSERT INTO public.instance_viewer_tickets(token_hash,grant_id,origin,expires_at)
        VALUES ($2,$1,$3,clock_timestamp()+interval '60 seconds');
$$;

-- Customer side (spitzli_api). The API authorized the project action
-- (instances.read, instances.viewer.open or instances.update) and bound
-- cloud.project; these functions add organization membership and roles.

CREATE FUNCTION read_instance_viewer(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT public.instance_viewer_detail(i.id) FROM public.instances i
    WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization);
$$;

-- The complete trail in pages of 50 (51 rows: one more marks the next page).
CREATE FUNCTION list_instance_viewer_events(instance_id bigint, after_id bigint)
RETURNS TABLE (id bigint, action text, grant_id bigint, actor bigint, operator boolean, staff_subject text,
    reason text, request_id text, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT e.id,e.action,e.grant_id,e.actor,e.staff_subject IS NOT NULL,e.staff_subject,e.reason,e.request_id,e.at
    FROM public.instance_viewer_events e JOIN public.instances i ON i.id=e.instance
    WHERE e.instance=$1 AND e.id>$2 AND i.project::text=current_setting('cloud.project',true)
      AND public.instance_caller_role(i.organization) IS NOT NULL
      AND public.instance_bound(i.project,i.organization)
    ORDER BY e.id LIMIT 51;
$$;

-- Ticket for the caller's own grant, created on first use. Returns 1, NULL
-- (not visible), -1 (the instance offers no viewer), -4 (an owner or admin
-- revoked the caller's access and has not lifted the block).
CREATE FUNCTION customer_instance_viewer_ticket(instance_id bigint, ticket bytea, view_origin text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    org bigint;
    chosen bigint;
BEGIN
    -- FOR SHARE: revocations and lifts (FOR UPDATE) either precede or wait.
    SELECT i.organization INTO org FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR SHARE;
    IF NOT FOUND OR caller IS NULL OR public.instance_locked_role(org) IS NULL THEN RETURN NULL; END IF;
    IF NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
    IF EXISTS (SELECT 1 FROM public.instance_viewer_grants g WHERE g.instance=$1 AND g.principal=caller AND g.blocked) THEN
        RETURN -4;
    END IF;
    INSERT INTO public.instance_viewer_grants(instance,principal,request_id) VALUES ($1,caller,$4)
        ON CONFLICT (instance,principal) WHERE revoked_at IS NULL AND principal IS NOT NULL DO NOTHING
        RETURNING id INTO chosen;
    IF chosen IS NULL THEN
        SELECT g.id INTO STRICT chosen FROM public.instance_viewer_grants g
            WHERE g.instance=$1 AND g.principal=caller AND g.revoked_at IS NULL;
    ELSE
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
            VALUES ($1,'grant',chosen,caller,$4);
    END IF;
    PERFORM public.issue_instance_viewer_ticket(chosen,$2,$3);
    RETURN 1;
END $$;

-- Organization owners and admins allow or withdraw operator access; a
-- withdrawal revokes every operator grant at once. Returns 1, NULL (not
-- visible), -1 (allowing on an instance without viewer), -5 (not owner or admin).
CREATE FUNCTION set_instance_viewer_operator_access(instance_id bigint, allowed boolean, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    current public.instances%ROWTYPE;
    caller_role text;
BEGIN
    SELECT i.* INTO current FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND OR caller IS NULL THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(current.organization);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    IF $2 AND NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
    IF current.viewer_operator_access IS NOT DISTINCT FROM $2 THEN RETURN 1; END IF;
    UPDATE public.instances SET viewer_operator_access=$2 WHERE id=$1;
    INSERT INTO public.instance_viewer_events(instance,action,actor,request_id)
        VALUES ($1,CASE WHEN $2 THEN 'approve' ELSE 'withdraw' END,caller,$3);
    IF NOT $2 THEN
        WITH revoked AS (UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp(),revoked_by=caller
            WHERE g.instance=$1 AND g.staff_subject IS NOT NULL AND g.revoked_at IS NULL RETURNING g.id)
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
            SELECT $1,'revoke',r.id,caller,$3 FROM revoked r;
    END IF;
    RETURN 1;
END $$;

-- Owners and admins revoke any grant of the instance, members only their own.
-- A revocation by someone other than the member blocks new grants for that
-- member or staff identity until lifted. Returns 1, NULL (not visible), 0 (no
-- such open grant), -5 (not allowed).
CREATE FUNCTION revoke_instance_viewer_grant(instance_id bigint, viewer_grant bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    org bigint;
    caller_role text;
    owner bigint;
BEGIN
    SELECT i.organization INTO org FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND OR caller IS NULL THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(org);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    SELECT g.principal INTO owner FROM public.instance_viewer_grants g
        WHERE g.id=$2 AND g.instance=$1 AND g.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN 0; END IF;
    IF caller_role NOT IN ('owner','admin') AND owner IS DISTINCT FROM caller THEN RETURN -5; END IF;
    UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp(),revoked_by=caller,
        blocked=owner IS DISTINCT FROM caller WHERE g.id=$2;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
        VALUES ($1,'revoke',$2,caller,$3);
    RETURN 1;
END $$;

-- Owners and admins lift the block a revocation left for the member or staff
-- identity of `blocked_grant`. Returns 1, NULL (not visible), 0 (no such
-- block), -5 (not owner or admin).
CREATE FUNCTION lift_instance_viewer_block(instance_id bigint, blocked_grant bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    org bigint;
    caller_role text;
    chosen public.instance_viewer_grants%ROWTYPE;
BEGIN
    SELECT i.organization INTO org FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR UPDATE;
    IF NOT FOUND OR caller IS NULL THEN RETURN NULL; END IF;
    caller_role := public.instance_locked_role(org);
    IF caller_role IS NULL THEN RETURN NULL; END IF;
    IF caller_role NOT IN ('owner','admin') THEN RETURN -5; END IF;
    SELECT g.* INTO chosen FROM public.instance_viewer_grants g WHERE g.id=$2 AND g.instance=$1 AND g.blocked;
    IF NOT FOUND THEN RETURN 0; END IF;
    UPDATE public.instance_viewer_grants g SET blocked=false
        WHERE g.instance=$1 AND g.blocked AND g.principal IS NOT DISTINCT FROM chosen.principal
          AND g.staff_issuer IS NOT DISTINCT FROM chosen.staff_issuer
          AND g.staff_subject IS NOT DISTINCT FROM chosen.staff_subject;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
        VALUES ($1,'unblock',$2,caller,$3);
    RETURN 1;
END $$;

-- Viewer plugin side (spitzli_api, /internal/v1/viewer with the viewer
-- service token). Redeem consumes the ticket even when the origin or
-- admission fails. It locks the instance, then the grant (the order of the
-- revocation and withdrawal functions), so a concurrent revocation either
-- commits first and refuses the redeem or waits for it and ends the session
-- at the next re-admission. Customer sessions last 1 hour, operator sessions
-- also end with their grant. The API writes the `open` event once IAM admitted
-- the session (record_instance_viewer_open).
CREATE FUNCTION redeem_instance_viewer_ticket(ticket bytea, view_origin text, session bytea)
RETURNS TABLE (instance bigint, grant_id bigint, principal bigint, project bigint, staff_issuer text,
    staff_subject text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE
    chosen bigint;
    bound_origin text;
    g public.instance_viewer_grants%ROWTYPE;
BEGIN
    -- Any attempt burns the ticket, also one at another instance's origin.
    UPDATE public.instance_viewer_tickets t SET consumed_at=clock_timestamp()
        WHERE t.token_hash=$1 AND t.consumed_at IS NULL AND t.expires_at>clock_timestamp()
        RETURNING t.grant_id,t.origin INTO chosen,bound_origin;
    IF chosen IS NULL OR bound_origin IS DISTINCT FROM $2 THEN RETURN; END IF;
    PERFORM 1 FROM public.instances i WHERE i.id=(SELECT x.instance FROM public.instance_viewer_grants x WHERE x.id=chosen)
        FOR SHARE;
    SELECT * INTO STRICT g FROM public.instance_viewer_grants x WHERE x.id=chosen FOR SHARE;
    IF NOT public.instance_viewer_admissible(chosen) THEN RETURN; END IF;
    INSERT INTO public.instance_viewer_sessions(token_hash,grant_id,origin,expires_at)
        VALUES ($3,chosen,$2,least(clock_timestamp()+interval '1 hour',coalesce(g.expires_at,'infinity')));
    RETURN QUERY SELECT s.instance,s.grant_id,s.principal,s.project,s.staff_issuer,s.staff_subject,s.expires_at
        FROM public.admit_instance_viewer_session($3,$2) s;
END $$;

-- A ticket whose redemption failed part-way stays consumed.
CREATE FUNCTION burn_instance_viewer_ticket(ticket bytea) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    UPDATE public.instance_viewer_tickets t SET consumed_at=clock_timestamp() WHERE t.token_hash=$1 AND t.consumed_at IS NULL;
$$;

-- The `open` event of an admitted session, with the grant's reason for staff.
CREATE FUNCTION record_instance_viewer_open(session bytea, correlation text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,staff_issuer,staff_subject,reason,request_id)
        SELECT g.instance,'open',g.id,g.principal,g.staff_issuer,g.staff_subject,g.reason,$2
        FROM public.instance_viewer_sessions s JOIN public.instance_viewer_grants g ON g.id=s.grant_id
        WHERE s.token_hash=$1 AND s.ended_at IS NULL;
$$;

-- Re-admission: the session is open, unexpired, at its origin, and its grant
-- still admits. Customer sessions return principal and project, so the API
-- re-evaluates instances.viewer.open.
CREATE FUNCTION admit_instance_viewer_session(session bytea, view_origin text)
RETURNS TABLE (instance bigint, grant_id bigint, principal bigint, project bigint, staff_issuer text,
    staff_subject text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,g.id,g.principal,CASE WHEN g.principal IS NOT NULL THEN i.project END,g.staff_issuer,g.staff_subject,
        s.expires_at
    FROM public.instance_viewer_sessions s
    JOIN public.instance_viewer_grants g ON g.id=s.grant_id
    JOIN public.instances i ON i.id=g.instance
    WHERE s.token_hash=$1 AND s.origin=$2 AND s.ended_at IS NULL AND s.expires_at>clock_timestamp()
      AND public.instance_viewer_admissible(g.id);
$$;

CREATE FUNCTION end_instance_viewer_session(session bytea) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    UPDATE public.instance_viewer_sessions s SET ended_at=clock_timestamp() WHERE s.token_hash=$1 AND s.ended_at IS NULL;
$$;

-- Operator side: installation configuration role, staff identity from
-- cloud.config_staff_issuer/subject, granted by installation provisioning.

-- Grant the calling staff member access for 8 hours with a reason. Every
-- request is logged with its reason; an open grant is kept with its expiry.
-- Returns the grant ID, NULL (unknown instance), -1 (no viewer), -2 (the
-- organization has not allowed operator access), -3 (reason missing), -4 (the
-- organization revoked this staff member's access and has not lifted it),
-- -5 (fresh MFA missing).
CREATE FUNCTION operator_grant_instance_viewer(instance_id bigint, grant_reason text, correlation text, fresh_mfa boolean)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    access boolean;
    chosen bigint;
    denial text;
    valid_reason boolean := char_length(btrim(coalesce($2,''))) BETWEEN 1 AND 500 AND $2 !~ '[[:cntrl:]]';
BEGIN
    PERFORM public.operator_require_staff();
    SELECT i.viewer_operator_access INTO access FROM public.instances i WHERE i.id=$1 FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    denial := CASE
        WHEN $4 IS NOT TRUE THEN 'grant_no_mfa'
        WHEN NOT valid_reason THEN 'grant_invalid_reason'
        WHEN NOT public.instance_viewer_enabled($1) THEN 'grant_disabled'
        WHEN NOT access THEN 'grant_not_approved'
        WHEN EXISTS (SELECT 1 FROM public.instance_viewer_grants g
            WHERE g.instance=$1 AND g.blocked AND (g.staff_issuer,g.staff_subject)=(issuer,subject))
            THEN 'grant_blocked'
    END;
    IF denial IS NOT NULL THEN
        INSERT INTO public.instance_viewer_events(instance,action,staff_issuer,staff_subject,reason,request_id)
            VALUES ($1,denial,issuer,subject,CASE WHEN valid_reason THEN btrim($2) END,$3);
        RETURN CASE denial WHEN 'grant_disabled' THEN -1 WHEN 'grant_not_approved' THEN -2
            WHEN 'grant_invalid_reason' THEN -3 WHEN 'grant_blocked' THEN -4 ELSE -5 END;
    END IF;
    -- An expired grant is closed first, so the unique index admits a new one.
    UPDATE public.instance_viewer_grants g SET revoked_at=g.expires_at
        WHERE g.instance=$1 AND (g.staff_issuer,g.staff_subject)=(issuer,subject) AND g.revoked_at IS NULL
          AND g.expires_at<=clock_timestamp();
    INSERT INTO public.instance_viewer_grants(instance,staff_issuer,staff_subject,reason,request_id,expires_at)
        VALUES ($1,issuer,subject,btrim($2),$3,clock_timestamp()+interval '8 hours')
        ON CONFLICT (instance,staff_issuer,staff_subject) WHERE revoked_at IS NULL AND staff_subject IS NOT NULL
        DO NOTHING RETURNING id INTO chosen;
    IF chosen IS NULL THEN
        SELECT g.id INTO STRICT chosen FROM public.instance_viewer_grants g
            WHERE g.instance=$1 AND (g.staff_issuer,g.staff_subject)=(issuer,subject) AND g.revoked_at IS NULL;
    END IF;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,reason,request_id)
        VALUES ($1,'grant',chosen,issuer,subject,btrim($2),$3);
    RETURN chosen;
END $$;

-- Revoke the calling staff member's own grant. Returns whether one was open.
CREATE FUNCTION operator_revoke_instance_viewer(instance_id bigint, correlation text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    chosen bigint;
BEGIN
    PERFORM public.operator_require_staff();
    UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp()
        WHERE g.instance=$1 AND (g.staff_issuer,g.staff_subject)=(issuer,subject) AND g.revoked_at IS NULL
          AND g.expires_at>clock_timestamp()
        RETURNING g.id INTO chosen;
    IF chosen IS NULL THEN RETURN false; END IF;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,request_id)
        VALUES ($1,'revoke',chosen,issuer,subject,$2);
    RETURN true;
END $$;

-- Offboarding: config-serve calls this at start with its staff allowlist and
-- revokes every open operator grant of another issuer or subject. Needs no
-- staff identity, since it only takes access away. Returns the count.
CREATE FUNCTION operator_revoke_unlisted_viewer_grants(issuer text, subjects text[], correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    revoked integer;
BEGIN
    WITH closed AS (UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp()
        WHERE g.staff_subject IS NOT NULL AND g.revoked_at IS NULL
          AND (g.staff_issuer IS DISTINCT FROM $1 OR NOT g.staff_subject=ANY($2))
        RETURNING g.id,g.instance,g.staff_issuer,g.staff_subject)
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,reason,request_id)
        SELECT c.instance,'revoke',c.id,c.staff_issuer,c.staff_subject,'staff identity left the operator allowlist',$3
        FROM closed c;
    GET DIAGNOSTICS revoked = ROW_COUNT;
    RETURN revoked;
END $$;

-- Ticket for the calling staff member's open grant. Returns 1, 0 (no open
-- grant), -1 (no viewer), -2 (operator access withdrawn).
CREATE FUNCTION operator_instance_viewer_ticket(instance_id bigint, ticket bytea, view_origin text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    chosen public.instance_viewer_grants%ROWTYPE;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT g.* INTO chosen FROM public.instance_viewer_grants g
        WHERE g.instance=$1 AND g.revoked_at IS NULL
          AND (g.staff_issuer,g.staff_subject)=(current_setting('cloud.config_staff_issuer'),
              current_setting('cloud.config_staff_subject')) FOR SHARE;
    IF NOT FOUND THEN RETURN 0; END IF;
    IF chosen.expires_at<=clock_timestamp() THEN
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,reason,request_id)
            VALUES ($1,'ticket_expired',chosen.id,chosen.staff_issuer,chosen.staff_subject,chosen.reason,$4);
        RETURN 0;
    END IF;
    IF NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
    IF NOT public.instance_viewer_admissible(chosen.id) THEN RETURN -2; END IF;
    PERFORM public.issue_instance_viewer_ticket(chosen.id,$2,$3);
    RETURN 1;
END $$;

-- Operator view: the detail plus the latest 50 events.
CREATE FUNCTION operator_read_instance_viewer(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT public.instance_viewer_detail($1)||jsonb_build_object('events',
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',e.id::text,'action',e.action,
            'grant',e.grant_id::text,'actor',e.actor::text,'operator',e.staff_subject IS NOT NULL,
            'staffSubject',e.staff_subject,'reason',e.reason,'requestId',e.request_id,
            'at',extract(epoch FROM e.at)::bigint) ORDER BY e.id)
            FROM (SELECT * FROM public.instance_viewer_events x WHERE x.instance=$1 ORDER BY x.id DESC LIMIT 50) e),'[]'))
    WHERE EXISTS (SELECT 1 FROM public.instances i WHERE i.id=$1);
$$;

REVOKE ALL ON FUNCTION offering_spec_has_viewer(jsonb), instance_viewer_enabled(bigint),
    instance_viewer_admissible(bigint), instance_viewer_detail(bigint),
    issue_instance_viewer_ticket(bigint,bytea,text), read_instance_viewer(bigint),
    list_instance_viewer_events(bigint,bigint),
    customer_instance_viewer_ticket(bigint,bytea,text,text), set_instance_viewer_operator_access(bigint,boolean,text),
    revoke_instance_viewer_grant(bigint,bigint,text), lift_instance_viewer_block(bigint,bigint,text),
    redeem_instance_viewer_ticket(bytea,text,bytea), burn_instance_viewer_ticket(bytea),
    record_instance_viewer_open(bytea,text),
    admit_instance_viewer_session(bytea,text), end_instance_viewer_session(bytea),
    operator_grant_instance_viewer(bigint,text,text,boolean), operator_revoke_instance_viewer(bigint,text),
    operator_revoke_unlisted_viewer_grants(text,text[],text),
    operator_instance_viewer_ticket(bigint,bytea,text,text), operator_read_instance_viewer(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_instance_viewer(bigint), list_instance_viewer_events(bigint,bigint),
    customer_instance_viewer_ticket(bigint,bytea,text,text),
    set_instance_viewer_operator_access(bigint,boolean,text), revoke_instance_viewer_grant(bigint,bigint,text),
    lift_instance_viewer_block(bigint,bigint,text),
    redeem_instance_viewer_ticket(bytea,text,bytea), burn_instance_viewer_ticket(bytea),
    record_instance_viewer_open(bytea,text), admit_instance_viewer_session(bytea,text),
    end_instance_viewer_session(bytea) TO spitzli_api;
