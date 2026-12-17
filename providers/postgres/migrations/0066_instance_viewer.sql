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
-- path writes the revision or flips the mode. Existing rows are left alone;
-- instance_viewer_enabled refuses them at runtime.
CREATE FUNCTION refuse_saas_viewer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    offending boolean;
BEGIN
    -- NEW has different columns per table, so each branch reads only its own.
    IF TG_TABLE_NAME='offering_revisions' THEN
        offending := public.offering_spec_has_viewer(NEW.spec)
            AND EXISTS (SELECT 1 FROM public.offerings o WHERE o.id=NEW.offering AND o.saas_mode);
    ELSE
        offending := EXISTS (SELECT 1 FROM public.offering_revisions r
            WHERE r.offering=NEW.id AND public.offering_spec_has_viewer(r.spec));
    END IF;
    IF offending THEN
        RAISE EXCEPTION 'SaaS-mode offerings cannot include the database viewer' USING ERRCODE='check_violation';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION refuse_saas_viewer() FROM PUBLIC;
CREATE TRIGGER refuse_saas_viewer BEFORE INSERT ON offering_revisions
    FOR EACH ROW EXECUTE FUNCTION refuse_saas_viewer();
CREATE TRIGGER refuse_saas_viewer BEFORE UPDATE OF saas_mode ON offerings
    FOR EACH ROW WHEN (NEW.saas_mode AND NOT OLD.saas_mode) EXECUTE FUNCTION refuse_saas_viewer();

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

-- Persistent until revoked. A customer grant names the member's principal; an
-- operator grant names the staff identity and always carries a reason.
CREATE TABLE instance_viewer_grants (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    principal bigint REFERENCES principals,
    staff_issuer text CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    reason text CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz,
    CHECK ((principal IS NULL) <> (staff_subject IS NULL)),
    CHECK ((staff_subject IS NULL)=(staff_issuer IS NULL)),
    CHECK (staff_subject IS NULL OR reason IS NOT NULL)
);
CREATE UNIQUE INDEX instance_viewer_grants_member ON instance_viewer_grants (instance,principal)
    WHERE revoked_at IS NULL AND principal IS NOT NULL;
CREATE UNIQUE INDEX instance_viewer_grants_staff ON instance_viewer_grants (instance,staff_issuer,staff_subject)
    WHERE revoked_at IS NULL AND staff_subject IS NOT NULL;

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

-- Sessions end after 4 hours at the latest; the plugin re-admits every 30 s.
CREATE TABLE instance_viewer_sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash)=32),
    grant_id bigint NOT NULL REFERENCES instance_viewer_grants,
    origin text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    ended_at timestamptz
);
CREATE INDEX instance_viewer_sessions_grant ON instance_viewer_sessions (grant_id);
CREATE INDEX instance_viewer_sessions_expiry ON instance_viewer_sessions (expires_at);

-- Customer-visible trail: who allowed, granted, revoked or opened, when and why.
CREATE TABLE instance_viewer_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    instance bigint NOT NULL REFERENCES instances,
    action text NOT NULL CHECK (action IN ('approve','withdraw','grant','revoke','open')),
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

-- An open grant still admits: viewer enabled; operator grants need the
-- organization's approval, customer grants a current membership.
CREATE FUNCTION instance_viewer_admissible(grant_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.instance_viewer_grants g JOIN public.instances i ON i.id=g.instance
        WHERE g.id=$1 AND g.revoked_at IS NULL AND public.instance_viewer_enabled(i.id)
          AND CASE WHEN g.staff_subject IS NOT NULL THEN i.viewer_operator_access
              ELSE EXISTS (SELECT 1 FROM public.organization_memberships m
                  WHERE m.organization=i.organization AND m.principal=g.principal) END);
$$;

CREATE FUNCTION instance_viewer_detail(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('enabled',public.instance_viewer_enabled(i.id),
        'operatorAccess',i.viewer_operator_access,
        'grants',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id::text,'principal',g.principal::text,
            'operator',g.staff_subject IS NOT NULL,'staffSubject',g.staff_subject,'reason',g.reason,
            'createdAt',extract(epoch FROM g.created_at)::bigint) ORDER BY g.id)
            FROM public.instance_viewer_grants g WHERE g.instance=i.id AND g.revoked_at IS NULL),'[]'),
        -- ponytail: latest 100 events; page when an instance accumulates more.
        'events',coalesce((SELECT jsonb_agg(jsonb_build_object('id',e.id::text,'action',e.action,
            'grant',e.grant_id::text,'actor',e.actor::text,'operator',e.staff_subject IS NOT NULL,
            'staffSubject',e.staff_subject,'reason',e.reason,'requestId',e.request_id,
            'at',extract(epoch FROM e.at)::bigint) ORDER BY e.id)
            FROM (SELECT * FROM public.instance_viewer_events x WHERE x.instance=i.id ORDER BY x.id DESC LIMIT 100) e),'[]'))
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

-- Ticket for the caller's own grant, created on first use. Returns 1, NULL
-- (not visible), -1 (the instance offers no viewer).
CREATE FUNCTION customer_instance_viewer_ticket(instance_id bigint, ticket bytea, view_origin text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    caller bigint := public.workspace_account_principal();
    org bigint;
    chosen bigint;
BEGIN
    SELECT i.organization INTO org FROM public.instances i
        WHERE i.id=$1 AND i.project::text=current_setting('cloud.project',true)
          AND public.instance_bound(i.project,i.organization) FOR SHARE;
    IF NOT FOUND OR caller IS NULL OR public.instance_locked_role(org) IS NULL THEN RETURN NULL; END IF;
    IF NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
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
        WITH revoked AS (UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp()
            WHERE g.instance=$1 AND g.staff_subject IS NOT NULL AND g.revoked_at IS NULL RETURNING g.id)
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
            SELECT $1,'revoke',r.id,caller,$3 FROM revoked r;
    END IF;
    RETURN 1;
END $$;

-- Owners and admins revoke any grant of the instance, members only their own.
-- Returns 1, NULL (not visible), 0 (no such open grant), -5 (not allowed).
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
    UPDATE public.instance_viewer_grants g SET revoked_at=clock_timestamp() WHERE g.id=$2;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,request_id)
        VALUES ($1,'revoke',$2,caller,$3);
    RETURN 1;
END $$;

-- Viewer plugin side (spitzli_api, /internal/v1/viewer with the viewer
-- service token). Redeem consumes the ticket even when the origin or admission fails.
CREATE FUNCTION redeem_instance_viewer_ticket(ticket bytea, view_origin text, session bytea, correlation text)
RETURNS TABLE (instance bigint, grant_id bigint, principal bigint, project bigint, staff_subject text,
    expires_at timestamptz)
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
    IF chosen IS NULL OR bound_origin IS DISTINCT FROM $2 OR NOT public.instance_viewer_admissible(chosen) THEN
        RETURN;
    END IF;
    SELECT * INTO STRICT g FROM public.instance_viewer_grants x WHERE x.id=chosen;
    INSERT INTO public.instance_viewer_sessions(token_hash,grant_id,origin,expires_at)
        VALUES ($3,chosen,$2,clock_timestamp()+interval '4 hours');
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,actor,staff_issuer,staff_subject,request_id)
        VALUES (g.instance,'open',chosen,g.principal,g.staff_issuer,g.staff_subject,$4);
    RETURN QUERY SELECT s.instance,s.grant_id,s.principal,s.project,s.staff_subject,s.expires_at
        FROM public.admit_instance_viewer_session($3,$2) s;
END $$;

-- Re-admission: the session is open, unexpired, at its origin, and its grant
-- still admits. Customer sessions return principal and project, so the API
-- re-evaluates instances.viewer.open.
CREATE FUNCTION admit_instance_viewer_session(session bytea, view_origin text)
RETURNS TABLE (instance bigint, grant_id bigint, principal bigint, project bigint, staff_subject text,
    expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,g.id,g.principal,CASE WHEN g.principal IS NOT NULL THEN i.project END,g.staff_subject,s.expires_at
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

-- Grant the calling staff member access with a reason. Returns the grant ID
-- (an open grant is kept with its original reason), NULL (unknown instance),
-- -1 (no viewer), -2 (the organization has not allowed operator access),
-- -3 (reason missing).
CREATE FUNCTION operator_grant_instance_viewer(instance_id bigint, grant_reason text, correlation text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    access boolean;
    chosen bigint;
BEGIN
    PERFORM public.operator_require_staff();
    IF char_length(btrim(coalesce($2,''))) NOT BETWEEN 1 AND 500 THEN RETURN -3; END IF;
    -- FOR SHARE: a concurrent withdrawal (FOR UPDATE) either precedes or waits.
    SELECT i.viewer_operator_access INTO access FROM public.instances i WHERE i.id=$1 FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
    IF NOT access THEN RETURN -2; END IF;
    INSERT INTO public.instance_viewer_grants(instance,staff_issuer,staff_subject,reason,request_id)
        VALUES ($1,issuer,subject,btrim($2),$3)
        ON CONFLICT (instance,staff_issuer,staff_subject) WHERE revoked_at IS NULL AND staff_subject IS NOT NULL
        DO NOTHING RETURNING id INTO chosen;
    IF chosen IS NULL THEN
        SELECT g.id INTO STRICT chosen FROM public.instance_viewer_grants g
            WHERE g.instance=$1 AND (g.staff_issuer,g.staff_subject)=(issuer,subject) AND g.revoked_at IS NULL;
    ELSE
        INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,reason,request_id)
            VALUES ($1,'grant',chosen,issuer,subject,btrim($2),$3);
    END IF;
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
        RETURNING g.id INTO chosen;
    IF chosen IS NULL THEN RETURN false; END IF;
    INSERT INTO public.instance_viewer_events(instance,action,grant_id,staff_issuer,staff_subject,request_id)
        VALUES ($1,'revoke',chosen,issuer,subject,$2);
    RETURN true;
END $$;

-- Ticket for the calling staff member's open grant. Returns 1, 0 (no open
-- grant), -1 (no viewer), -2 (operator access withdrawn).
CREATE FUNCTION operator_instance_viewer_ticket(instance_id bigint, ticket bytea, view_origin text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    chosen bigint;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT g.id INTO chosen FROM public.instance_viewer_grants g
        WHERE g.instance=$1 AND g.revoked_at IS NULL
          AND (g.staff_issuer,g.staff_subject)=(current_setting('cloud.config_staff_issuer'),
              current_setting('cloud.config_staff_subject'));
    IF chosen IS NULL THEN RETURN 0; END IF;
    IF NOT public.instance_viewer_enabled($1) THEN RETURN -1; END IF;
    IF NOT public.instance_viewer_admissible(chosen) THEN RETURN -2; END IF;
    PERFORM public.issue_instance_viewer_ticket(chosen,$2,$3);
    RETURN 1;
END $$;

CREATE FUNCTION operator_read_instance_viewer(instance_id bigint) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT public.instance_viewer_detail($1);
$$;

REVOKE ALL ON FUNCTION offering_spec_has_viewer(jsonb), instance_viewer_enabled(bigint),
    instance_viewer_admissible(bigint), instance_viewer_detail(bigint),
    issue_instance_viewer_ticket(bigint,bytea,text), read_instance_viewer(bigint),
    customer_instance_viewer_ticket(bigint,bytea,text,text), set_instance_viewer_operator_access(bigint,boolean,text),
    revoke_instance_viewer_grant(bigint,bigint,text), redeem_instance_viewer_ticket(bytea,text,bytea,text),
    admit_instance_viewer_session(bytea,text), end_instance_viewer_session(bytea),
    operator_grant_instance_viewer(bigint,text,text), operator_revoke_instance_viewer(bigint,text),
    operator_instance_viewer_ticket(bigint,bytea,text), operator_read_instance_viewer(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_instance_viewer(bigint), customer_instance_viewer_ticket(bigint,bytea,text,text),
    set_instance_viewer_operator_access(bigint,boolean,text), revoke_instance_viewer_grant(bigint,bigint,text),
    redeem_instance_viewer_ticket(bytea,text,bytea,text), admit_instance_viewer_session(bytea,text),
    end_instance_viewer_session(bytea) TO spitzli_api;
