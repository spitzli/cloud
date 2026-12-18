-- Operator invitations of customer companies (Pachtify360 target note, rule 9).
-- Staff invite a company: the identity plugin creates its provider organization
-- and first account under the provisioning key `organization-invite-customer-`
-- plus the invitation key (a key space the raw invitation routes cannot reach;
-- the link records it as provenance, and the plugin manages that organization).
-- That account's first sign-in runs onboard_organization with it as owner and
-- binds the Core organization to the provider organization. The SaaS instance is
-- ordered only when the customer starts the setup. The verified token's issuer
-- and subject (cloud.issuer, cloud.subject) select the invitation, never a body.
-- Invitations and organization links store the canonical binding key. Normalize token issuers only for binding comparisons.
-- Unicode White_Space, matching Rust str::trim and the panel's Unicode property.
CREATE FUNCTION customer_trim(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT btrim($1,U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000');
$$;

-- Use one spelling for uniqueness, connector checks and advisory locks.
-- Existing aliases that collide must fail migration rather than pick an owner.
CREATE FUNCTION customer_issuer(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    -- Fold ASCII scheme and authority only. Preserve path bytes and case.
    WITH parts AS (
        SELECT regexp_match(rtrim($1,'/'), '^([^/]+://[^/]+)(/.*)?$') AS m
    ), authority AS (
        SELECT regexp_replace(lower(m[1] COLLATE "C"), ':0+([0-9]+)$', ':\1') AS origin, m[2] AS path FROM parts
    )
    SELECT CASE WHEN origin LIKE 'https://%' THEN regexp_replace(origin, ':443$', '')
                WHEN origin LIKE 'http://%' THEN regexp_replace(origin, ':80$', '')
                ELSE coalesce(origin,rtrim($1,'/')) END || coalesce(path,'') FROM authority;
$$;

LOCK TABLE identity_organization_links IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.identity_organization_links WHERE external_id IS NOT NULL
               GROUP BY public.customer_issuer(issuer),external_id HAVING count(*)>1) THEN
        RAISE EXCEPTION 'Canonical issuer collision in identity_organization_links'
            USING HINT='Verify ownership and detach duplicate links for the same issuer and external_id before retrying migration 0067.';
    END IF;
END $$;

-- Keep exact token issuers in identities. Only the binding lookup uses this index.
CREATE INDEX identities_customer_binding ON identities (public.customer_issuer(issuer),subject);
UPDATE identity_organization_link_audit SET issuer=public.customer_issuer(issuer)
    WHERE issuer<>public.customer_issuer(issuer);
UPDATE identity_organization_links SET issuer=public.customer_issuer(issuer)
    WHERE issuer<>public.customer_issuer(issuer);

CREATE FUNCTION normalize_organization_issuer() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    NEW.issuer := public.customer_issuer(NEW.issuer);
    RETURN NEW;
END $$;
CREATE TRIGGER canonical_issuer BEFORE INSERT OR UPDATE OF issuer ON identity_organization_link_audit
    FOR EACH ROW EXECUTE FUNCTION normalize_organization_issuer();
CREATE TRIGGER canonical_issuer BEFORE INSERT OR UPDATE OF issuer ON identity_organization_links
    FOR EACH ROW EXECUTE FUNCTION normalize_organization_issuer();

CREATE TABLE customer_invitations (
    id bigint PRIMARY KEY CHECK (id>0),
    operation_key text NOT NULL UNIQUE CHECK (operation_key ~ '^[0-9a-f]{32}$'),
    -- Inputs follow the identity plugin contract: names at most 100 bytes without
    -- control characters, the email printable ASCII (stored lower case), at most
    -- 200 bytes, local part 1-64.
    name text NOT NULL CHECK (name=public.customer_trim(name) AND octet_length(name) BETWEEN 1 AND 100
        AND name !~ U&'[\0001-\001F\007F-\009F]'),
    -- Organization and instance slug, reserved while pending, invited or joined
    -- (customer_slug_held); afterwards the organization and instance hold it.
    slug text NOT NULL,
    -- Contact data: required while pending or invited, the names erased on the
    -- join, the email when the organization is archived, all of it on revoke or expiry.
    email text CHECK (octet_length(email)<=200 AND email ~ '^[!-~]+$' AND email !~ '[A-Z]'
        AND email ~ '^[^@]{1,64}@[^@]*[.][^@]*$'),
    given_name text CHECK (given_name=public.customer_trim(given_name) AND octet_length(given_name) BETWEEN 1 AND 100
        AND given_name !~ U&'[\0001-\001F\007F-\009F]'),
    family_name text CHECK (family_name=public.customer_trim(family_name) AND octet_length(family_name) BETWEEN 1 AND 100
        AND family_name !~ U&'[\0001-\001F\007F-\009F]'),
    provider_instance text NOT NULL CHECK (provider_instance ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
    external_id text CHECK (octet_length(external_id) BETWEEN 1 AND 256),
    -- A rejected binding is evidence for cleanup, never an admission binding.
    -- It can duplicate another invitation's unique external ID or subject.
    conflict_external_id text CHECK (octet_length(conflict_external_id) BETWEEN 1 AND 256),
    subject text CHECK (octet_length(subject) BETWEEN 1 AND 256),
    -- pending: provider outcome unconfirmed; invited: awaiting first sign-in;
    -- joined: Core organization exists; started: SaaS setup ordered;
    -- revoked by staff, or expired unjoined after expires_at.
    state text NOT NULL CHECK (state IN ('pending','invited','joined','started','revoked','expired')),
    organization bigint UNIQUE REFERENCES cloud_organizations,
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 days',
    -- The provider invitation call that may still run (`inviting_request` is its
    -- request ID). Calls are serialized per invitation; a claim ends with a
    -- definite provider answer of that call, or lapses after two minutes (the
    -- provider call deadline is 30 seconds).
    inviting_since timestamptz,
    inviting_request text CHECK (inviting_request ~ '^[0-9a-f]{32}$'),
    -- The provider organization still needs removal (revoked, expired, or staff
    -- asked after an archive); false only once a removal is confirmed and no
    -- invitation call can create it again.
    provider_cleanup boolean NOT NULL DEFAULT false,
    -- A removal saw no organization under the key. That is only a snapshot (the
    -- provider may not show it yet, and any invitation call, also one that failed,
    -- lapsed or answered conflict, may have created it), so every such answer is
    -- confirmed by one more removal at this time.
    cleanup_recheck_at timestamptz,
    -- The server-generated random request ID fences one attempt per invitation.
    -- The unique (issuer,external_id) binding reserves the organization.
    removing_request text CHECK (removing_request ~ '^[0-9a-f]{32}$'),
    removing_since timestamptz,
    CHECK ((removing_since IS NULL) = (removing_request IS NULL)),
    CHECK (removing_since IS NULL OR (provider_cleanup AND external_id IS NOT NULL)),
    -- No automatic removal while held (staff retry it): the invitee verified
    -- its email or signed up (lifted by a staff confirmation), another account
    -- is in the organization (resolved manually at the provider, never
    -- overridden), or the provider does not advertise the removal guard.
    cleanup_hold text CHECK (cleanup_hold IN ('verified_account','foreign_account','removal_unguarded')),
    -- Staff confirmed removing verified accounts; kept until the removal succeeds.
    cleanup_confirmed boolean NOT NULL DEFAULT false,
    -- Failed removals back off (one minute, doubling, at most one hour).
    cleanup_attempts integer NOT NULL DEFAULT 0 CHECK (cleanup_attempts>=0),
    next_cleanup_at timestamptz,
    -- The removal was confirmed at this time (shown; not repeated on request).
    provider_removed_at timestamptz,
    UNIQUE (issuer,external_id),
    UNIQUE (issuer,subject),
    CHECK ((external_id IS NULL) = (subject IS NULL)),
    CHECK ((inviting_since IS NULL) = (inviting_request IS NULL)),
    CHECK (state<>'pending' OR external_id IS NULL),
    CHECK (state NOT IN ('invited','joined','started') OR external_id IS NOT NULL),
    CHECK ((state IN ('joined','started')) = (organization IS NOT NULL)),
    CHECK (state NOT IN ('pending','invited') OR (email IS NOT NULL AND given_name IS NOT NULL AND family_name IS NOT NULL)),
    CHECK (state NOT IN ('joined','started') OR (given_name IS NULL AND family_name IS NULL)),
    CHECK (state NOT IN ('revoked','expired') OR (email IS NULL AND given_name IS NULL AND family_name IS NULL)),
    CHECK (state NOT IN ('pending','invited') OR NOT provider_cleanup),
    CHECK (provider_cleanup OR (cleanup_recheck_at IS NULL AND cleanup_hold IS NULL AND NOT cleanup_confirmed
        AND cleanup_attempts=0 AND next_cleanup_at IS NULL)),
    CHECK (NOT provider_cleanup OR provider_removed_at IS NULL)
);
CREATE TRIGGER canonical_issuer BEFORE INSERT OR UPDATE OF issuer ON customer_invitations
    FOR EACH ROW EXECUTE FUNCTION normalize_organization_issuer();
CREATE UNIQUE INDEX customer_invitations_open_slug ON customer_invitations (slug)
    WHERE state IN ('pending','invited','joined');
CREATE INDEX customer_invitations_cleanup ON customer_invitations (id) WHERE provider_cleanup;

CREATE TABLE customer_invitation_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- A refusal before any invitation was recorded names its operation key instead.
    invitation bigint REFERENCES customer_invitations,
    operation_key text CHECK (operation_key ~ '^[0-9a-f]{32}$'),
    action text NOT NULL CHECK (action IN ('invite','invited','joined','started','rejected','revoked','cleanup',
        'removed','remove_failed','expired','cleanup_requested','cleanup_discarded','reconciled')),
    -- For `removed`: the plugin removed the organization (true) or saw none (false).
    -- A fixed reason code of a refusal, or the removed provider organization.
    detail text CHECK (char_length(detail) BETWEEN 1 AND 256),
    -- staff (staff_issuer/subject), the invited account (its principal once it
    -- has one) or Core itself (system: expiry, cleanup sweep).
    actor text NOT NULL CHECK (actor IN ('staff','account','system')),
    staff_issuer text,
    staff_subject text,
    principal bigint REFERENCES principals,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- Identical consecutive refusals within ten minutes count on one row.
    repeats integer NOT NULL DEFAULT 1 CHECK (repeats>0),
    last_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_request_id text CHECK (last_request_id ~ '^[0-9a-f]{32}$'),
    CHECK ((invitation IS NULL) <> (operation_key IS NULL)),
    CHECK ((staff_issuer IS NULL) = (staff_subject IS NULL)),
    CHECK ((actor='staff') = (staff_subject IS NOT NULL)),
    CHECK (actor='account' OR principal IS NULL)
);
CREATE INDEX customer_invitation_events_invitation ON customer_invitation_events (invitation,id);
CREATE INDEX customer_invitation_events_key ON customer_invitation_events (operation_key,id) WHERE invitation IS NULL;

-- Raw identity account operations (POST/DELETE identity-organizations/invitations).
CREATE TABLE identity_account_audit (
    request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    provider_instance text NOT NULL,
    issuer text NOT NULL,
    staff_issuer text NOT NULL,
    staff_subject text NOT NULL,
    operation text NOT NULL CHECK (operation IN ('invite','remove')),
    provisioning_key text NOT NULL CHECK (char_length(provisioning_key) BETWEEN 1 AND 200),
    allow_verified_accounts boolean NOT NULL,
    result_code text,
    outcome text NOT NULL CHECK (outcome IN ('requested','applied','failed')),
    external_id text,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    removal_until timestamptz
);
CREATE INDEX raw_invitation_target ON identity_account_audit (issuer,provider_instance,provisioning_key)
    WHERE operation='invite' AND outcome='applied';
CREATE INDEX raw_removal_leases ON identity_account_audit (issuer,external_id,removal_until)
    WHERE removal_until IS NOT NULL;
ALTER TABLE customer_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity_account_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_invitations, customer_invitation_events, identity_account_audit FROM PUBLIC;

-- A link created by a customer invitation records the invitation's provider key
-- and name (provenance). The identity plugin manages that organization: it
-- refuses EnsureOrganization for invitation keys, so such a link is never
-- provisioned again; after a detach, staff link it by external ID.
ALTER TABLE identity_organization_links
    DROP CONSTRAINT identity_organization_links_provisioning_key_check,
    ADD CONSTRAINT identity_organization_links_provisioning_key_check
        CHECK (provisioning_key ~ '^(organization-invite-customer-)?[0-9a-f]{32}$'),
    DROP CONSTRAINT identity_organization_links_provisioning_name_check,
    ADD CONSTRAINT identity_organization_links_provisioning_name_check
        CHECK (char_length(provisioning_name) BETWEEN 1 AND 200);

-- Reinstall the 0040 and 0059 entry points with normalized arguments.
-- CREATE OR REPLACE keeps installation-specific operator grants on the
-- original functions. Staff issuer and subject remain exact audit evidence.
CREATE OR REPLACE FUNCTION begin_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text,
    desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text
) RETURNS TABLE (status text, provisioning_key text, proposed_name text, operation text, target_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    org_name text;
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
    stable_name text;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    SELECT o.name INTO org_name FROM public.cloud_organizations o
        WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN
        RETURN QUERY SELECT 'stale'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF link.state IN ('pending','unknown','linked')
       AND (link.provider_instance<>$3 OR link.issuer<>$4) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF link.state='linked' OR (link.state='pending' AND link.started_at>clock_timestamp()-interval '2 minutes') THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF $5='reconcile' THEN
        IF link.state IS NULL OR link.state NOT IN ('pending','unknown') THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
            RETURN;
        END IF;
        next_operation := link.operation;
        next_target := link.target_id;
        UPDATE public.identity_organization_link_audit a SET outcome='unknown',finished_at=clock_timestamp()
            WHERE a.request_id=link.request_id AND a.outcome='pending';
    ELSIF $5 NOT IN ('link','provision') OR link.state IN ('pending','unknown') THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    stable_name := link.provisioning_name;
    IF next_operation='provision' THEN
        stable_name := coalesce(stable_name,org_name);
    END IF;
    INSERT INTO public.identity_organization_links
        (organization,provider_instance,issuer,revision,provisioning_key,provisioning_name,state,operation,target_id,request_id)
        VALUES ($1,$3,$4,1,$7,stable_name,'pending',next_operation,next_target,$8)
        ON CONFLICT(organization) DO UPDATE SET
          provider_instance=$3,issuer=$4,revision=link.revision+1,provisioning_name=stable_name,
          state='pending',operation=next_operation,target_id=next_target,request_id=$8,started_at=clock_timestamp();
    INSERT INTO public.identity_organization_link_audit
        (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,target_id)
        VALUES ($8,$1,$3,$4,$9,$10,$5,'pending',next_target);
    RETURN QUERY SELECT 'pending'::text,coalesce(link.provisioning_key,$7),stable_name,next_operation,next_target;
END;
$$;

CREATE OR REPLACE FUNCTION detach_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text,
    correlation text, actor_issuer text, actor_subject text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE link public.identity_organization_links%ROWTYPE;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN RETURN 'stale'; END IF;
    IF link.state IS NULL OR link.state='detached' THEN RETURN 'detached'; END IF;
    IF link.state<>'linked' OR link.provider_instance<>$3 OR link.issuer<>$4 THEN RETURN 'conflict'; END IF;
    UPDATE public.identity_organization_links l
        SET state='detached',external_id=NULL,external_name=NULL,revision=l.revision+1,request_id=$5
        WHERE l.organization=$1;
    INSERT INTO public.identity_organization_link_audit
        (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
        VALUES ($5,$1,$3,$4,$6,$7,'detach','applied',link.external_id,clock_timestamp());
    RETURN 'detached';
END;
$$;

CREATE OR REPLACE FUNCTION operator_archive_onboarded_organization(
    org_id bigint, correlation text, actor_issuer text, actor_subject text,
    instance_name text, canonical_issuer text, expected_external text
) RETURNS TABLE (status text, external_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    archived timestamptz;
    link public.identity_organization_links%ROWTYPE;
    workspaces bigint[];
    owned_projects bigint[];
    previous text;
    memberships integer := 0;
    invitations integer := 0;
    bindings integer := 0;
    credentials integer := 0;
    n integer;
    now_at timestamptz;
BEGIN
    canonical_issuer := public.customer_issuer($6);
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Organization archive requires read committed isolation';
    END IF;
    SELECT o.archived_at INTO archived FROM public.cloud_organizations o
        WHERE o.id=$1 AND EXISTS (SELECT 1 FROM public.organization_onboardings r WHERE r.organization=o.id)
        FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text; RETURN; END IF;
    SELECT array_agg(w.workspace ORDER BY w.workspace) INTO workspaces
        FROM public.workspace_ownership w WHERE w.organization=$1;
    workspaces := coalesce(workspaces,'{}');
    PERFORM 1 FROM public.organizations w WHERE w.id=ANY(workspaces) ORDER BY w.id FOR UPDATE;
    SELECT array_agg(p.id ORDER BY p.id) INTO owned_projects FROM public.projects p WHERE p.organization=ANY(workspaces);
    owned_projects := coalesce(owned_projects,'{}');
    now_at := clock_timestamp();

    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1 FOR UPDATE;
    IF link.state IN ('pending','unknown') THEN RETURN QUERY SELECT 'busy'::text,NULL::text; RETURN; END IF;
    IF link.state='linked' THEN
        IF link.provider_instance<>$5 OR link.issuer<>$6 THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text; RETURN;
        END IF;
        IF $7 IS DISTINCT FROM link.external_id THEN RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN; END IF;
    ELSIF archived IS NOT NULL THEN
        SELECT a.external_organization INTO previous FROM public.operator_organization_audit a
            WHERE a.organization=$1 ORDER BY a.id LIMIT 1;
        IF $7 IS DISTINCT FROM previous THEN RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN; END IF;
    ELSIF $7 IS NOT NULL THEN
        RETURN QUERY SELECT 'mismatch'::text,NULL::text; RETURN;
    END IF;

    -- Same lock order as policy edits: organization, workspaces, projects.
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('organizations',$1));
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('workspaces',w)) FROM unnest(workspaces) w ORDER BY w;
    PERFORM pg_advisory_xact_lock(public.iam_policy_lock_key('projects',p)) FROM unnest(owned_projects) p ORDER BY p;

    IF link.state='linked' THEN
        UPDATE public.identity_organization_links l
            SET state='detached',external_id=NULL,external_name=NULL,revision=l.revision+1,request_id=$2
            WHERE l.organization=$1;
        INSERT INTO public.identity_organization_link_audit
            (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
            VALUES ($2,$1,link.provider_instance,link.issuer,$3,$4,'detach','applied',link.external_id,now_at);
        previous := link.external_id;
    END IF;

    -- Membership removal triggers clear member IAM bindings, groups,
    -- delegations, impersonation and customer-managed project roles.
    DELETE FROM public.organization_memberships m WHERE m.organization=$1;
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;
    UPDATE public.workspace_memberships m SET revoked_at=now_at
        WHERE m.workspace=ANY(workspaces) AND m.revoked_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;
    DELETE FROM public.members m USING public.teams t WHERE m.team=t.id AND t.organization=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; memberships := memberships+n;

    UPDATE public.workspace_invitations i SET revoked_at=now_at
        WHERE i.workspace=ANY(workspaces) AND i.revoked_at IS NULL AND i.accepted_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; invitations := invitations+n;
    UPDATE public.organization_invitations i SET closed_at=now_at WHERE i.organization=$1 AND i.closed_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; invitations := invitations+n;

    WITH removed AS (
        DELETE FROM public.iam_bindings b WHERE b.effect='allow' AND (
            (b.scope='organizations' AND b.resource=$1)
            OR (b.scope='workspaces' AND b.resource=ANY(workspaces))
            OR (b.scope='projects' AND b.resource=ANY(owned_projects)))
        RETURNING b.scope,b.resource
    ), bumped AS (
        UPDATE public.iam_policies q SET revision=q.revision+1
        WHERE q.effect='allow' AND (q.scope,q.resource) IN (SELECT r.scope,r.resource FROM removed r)
    )
    SELECT count(*) INTO n FROM removed;
    bindings := bindings+n;
    DELETE FROM public.project_roles r WHERE r.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.build_webhook_actors a WHERE a.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.workload_log_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.build_log_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    DELETE FROM public.project_action_grants g WHERE g.project=ANY(owned_projects);
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;
    UPDATE public.mcp_delegation_permissions d SET revoked_at=now_at
        WHERE d.project=ANY(owned_projects) AND d.revoked_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; bindings := bindings+n;

    DELETE FROM public.workload_identity_tokens t WHERE t.workspace=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    DELETE FROM public.iam_service_account_tokens t WHERE t.workspace=ANY(workspaces);
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.iam_service_account_impersonators i SET enabled=false,revision=i.revision+1
        WHERE i.workspace=ANY(workspaces) AND i.enabled;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_grants g SET disabled_at=now_at WHERE g.workspace=ANY(workspaces) AND g.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_bindings b SET disabled_at=now_at WHERE b.workspace=ANY(workspaces) AND b.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_identity_providers p SET disabled_at=now_at WHERE p.workspace=ANY(workspaces) AND p.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;
    UPDATE public.workload_service_accounts s SET disabled_at=now_at WHERE s.workspace=ANY(workspaces) AND s.disabled_at IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT; credentials := credentials+n;

    IF archived IS NULL OR memberships+invitations+bindings+credentials>0 OR link.state='linked' THEN
        UPDATE public.cloud_organizations SET archived_at=coalesce(archived_at,now_at) WHERE id=$1;
        INSERT INTO public.operator_organization_audit
            (organization,staff_issuer,staff_subject,action,request_id,external_organization,
             revoked_memberships,closed_invitations,removed_bindings,revoked_credentials,at)
            VALUES ($1,$3,$4,'organization.archived',$2,previous,memberships,invitations,bindings,credentials,now_at);
    END IF;
    RETURN QUERY SELECT 'archived'::text,previous;
END;
$$;

-- 0046 plus `managed`: provision (and its reconcile) of an invitation link.
CREATE OR REPLACE FUNCTION begin_scoped_identity_organization_binding(
    org_id bigint, expected bigint, instance_name text, canonical_issuer text, requested_operation text,
    desired_id text, new_key text, correlation text, actor_issuer text, actor_subject text,
    allowed_ids text[], allow_provisioning boolean
) RETURNS TABLE (status text, provisioning_key text, proposed_name text, operation text, target_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    link public.identity_organization_links%ROWTYPE;
    next_operation text := $5;
    next_target text := $6;
BEGIN
    canonical_issuer := public.customer_issuer($4);
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1;
    IF coalesce(link.revision,0)<>$2 THEN
        RETURN QUERY SELECT 'stale'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF $5='reconcile' AND link.state IN ('pending','unknown') THEN
        IF link.provider_instance<>$3 OR link.issuer<>$4 THEN
            RETURN QUERY SELECT 'conflict'::text,NULL::text,NULL::text,NULL::text,NULL::text;
            RETURN;
        END IF;
        next_operation := link.operation;
        next_target := link.target_id;
    END IF;
    IF next_operation='provision' AND link.provisioning_key LIKE 'organization-invite-%' THEN
        RETURN QUERY SELECT 'managed'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF (next_operation='provision' AND (NOT coalesce($12,false) OR $11 IS NOT NULL))
       OR (next_operation='link' AND $11 IS NOT NULL AND NOT coalesce(next_target=ANY($11),false)) THEN
        RETURN QUERY SELECT 'denied'::text,NULL::text,NULL::text,NULL::text,NULL::text;
        RETURN;
    END IF;
    RETURN QUERY SELECT *
        FROM public.begin_identity_organization_binding($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
END;
$$;

-- One audit event. Identical consecutive refusals (rejected, remove_failed)
-- within ten minutes count on the previous row instead of adding one.
CREATE FUNCTION customer_event(invitation_id bigint, key text, event_action text, event_detail text,
    event_actor text, actor_issuer text, actor_subject text, account bigint, correlation text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE previous public.customer_invitation_events%ROWTYPE;
BEGIN
    IF $3 IN ('rejected','remove_failed') THEN
        IF $1 IS NOT NULL THEN
            SELECT e.* INTO previous FROM public.customer_invitation_events e
                WHERE e.invitation=$1 AND e.action<>'cleanup_requested' ORDER BY e.id DESC LIMIT 1 FOR UPDATE;
        ELSE
            SELECT e.* INTO previous FROM public.customer_invitation_events e
                WHERE e.invitation IS NULL AND e.operation_key=$2 ORDER BY e.id DESC LIMIT 1 FOR UPDATE;
        END IF;
        IF previous.id IS NOT NULL AND previous.last_at>clock_timestamp()-interval '10 minutes'
           AND (previous.action,previous.detail,previous.actor,previous.staff_issuer,previous.staff_subject,
               previous.principal) IS NOT DISTINCT FROM ($3,left($4,256),$5,$6,$7,$8) THEN
            UPDATE public.customer_invitation_events
                SET repeats=repeats+1,last_at=clock_timestamp(),last_request_id=$9 WHERE id=previous.id;
            RETURN;
        END IF;
    END IF;
    INSERT INTO public.customer_invitation_events(invitation,operation_key,action,detail,actor,
        staff_issuer,staff_subject,principal,request_id)
        VALUES ($1,CASE WHEN $1 IS NULL THEN $2 END,$3,left($4,256),$5,$6,$7,$8,$9);
END $$;

-- The invitation an account-side function is working on may use its own slug.
-- Only join and start set cloud.customer_invitation, and only for the invited
-- account's own verified identity.
CREATE FUNCTION customer_invitation_in_progress(invitation_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.customer_invitations c
        WHERE c.id=$1 AND c.id::text=current_setting('cloud.customer_invitation',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND c.issuer=public.customer_issuer(current_setting('cloud.issuer',true)));
$$;

-- Shared slug reservation: every path that creates or renames an organization
-- or creates an instance takes the slug's lock, then asks whether an open
-- invitation holds it. The lock serializes invitations against those paths.
--
-- Callers take the lock in its own statement first; every check after it is a
-- new statement and so sees, under READ COMMITTED, what committed while it
-- waited. A REPEATABLE READ snapshot could predate the wait, so it is refused.
CREATE FUNCTION lock_slug(candidate text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'slug reservation needs READ COMMITTED' USING ERRCODE='invalid_transaction_state';
    END IF;
    PERFORM pg_advisory_xact_lock(1131639625, hashtext(coalesce($1,'')));
END $$;

CREATE FUNCTION customer_slug_held(candidate text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM public.lock_slug($1);
    RETURN EXISTS (SELECT 1 FROM public.customer_invitations c WHERE c.slug=$1
        AND (c.state='joined' OR (c.state IN ('pending','invited') AND c.expires_at>clock_timestamp()))
        AND NOT public.customer_invitation_in_progress(c.id));
END $$;

-- Instance slugs: syntax, the reserved list and open invitations.
CREATE OR REPLACE FUNCTION instance_slug_allowed(candidate text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NOT coalesce($1 ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$' AND substr($1,3,2)<>'--' AND $1 !~ '^i[0-9]+$'
        AND NOT EXISTS (SELECT 1 FROM public.instance_reserved_slugs s WHERE s.slug=$1),false) THEN
        RETURN false;
    END IF;
    PERFORM public.lock_slug($1);
    RETURN NOT public.customer_slug_held($1);
END $$;

-- 0036 with the invitation reservation.
CREATE OR REPLACE FUNCTION create_cloud_organization(org_id bigint, org_name text, org_slug text, owner_email text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor_id bigint := public.workspace_account_principal();
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    PERFORM public.lock_slug($3);
    IF public.customer_slug_held($3) THEN RETURN 0; END IF;
    INSERT INTO public.cloud_organizations(id,name,slug) VALUES ($1,$2,$3)
        ON CONFLICT(slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    INSERT INTO public.organization_memberships(organization,principal,email,role) VALUES($1,actor_id,$4,'owner');
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,actor_id,'organization.created',$5);
    RETURN 1;
END;
$$;

-- 0036 with the invitation reservation. A joined organization keeps its slug
-- until its setup has started, so the instance gets the invited address.
CREATE OR REPLACE FUNCTION update_cloud_organization(org_id bigint, org_name text, org_slug text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF $3 IS NOT NULL THEN PERFORM public.lock_slug($3); END IF;
    IF $3 IS NOT NULL AND $3 IS DISTINCT FROM (SELECT o.slug FROM public.cloud_organizations o WHERE o.id=$1)
       AND (public.customer_slug_held($3)
            OR EXISTS (SELECT 1 FROM public.customer_invitations c WHERE c.organization=$1 AND c.state='joined')) THEN
        RETURN 0;
    END IF;
    BEGIN
        UPDATE public.cloud_organizations SET name=coalesce($2,name),slug=coalesce($3,slug) WHERE id=$1;
    EXCEPTION WHEN unique_violation THEN RETURN 0;
    END;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.updated',$4);
    RETURN 1;
END;
$$;

-- Unjoined invitations end after expires_at: the slug is free, the contact
-- data erased and the provider organization due for removal. Runs on every
-- invitation write and list and periodically from config-serve, each under its
-- request ID; returns how many invitations expired.
CREATE FUNCTION expire_customer_invitations(correlation text, only_id bigint) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH expired AS (
        UPDATE public.customer_invitations SET state='expired',email=NULL,given_name=NULL,family_name=NULL,
            provider_cleanup=true,next_cleanup_at=clock_timestamp()
        WHERE ($2 IS NULL OR id=$2) AND state IN ('pending','invited') AND expires_at<=clock_timestamp() RETURNING id),
    recorded AS (
        INSERT INTO public.customer_invitation_events(invitation,action,actor,request_id)
        SELECT id,'expired','system',$1 FROM expired RETURNING 1)
    SELECT count(*) FROM recorded;
$$;

CREATE FUNCTION expire_customer_invitations(correlation text) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT public.expire_customer_invitations($1,NULL);
$$;

-- Contact email of a customer whose organization is archived.
CREATE FUNCTION erase_archived_customer_contact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    UPDATE public.customer_invitations SET email=NULL WHERE organization=NEW.id AND email IS NOT NULL;
    RETURN NULL;
END $$;
CREATE TRIGGER cloud_organizations_customer_contact AFTER UPDATE OF archived_at ON cloud_organizations
    FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
    EXECUTE FUNCTION erase_archived_customer_contact();

-- The SaaS decision of enqueue_saas (0062) for one onboarding receipt. `wanted`
-- names the instance (the invited slug) and is never replaced; NULL uses the
-- organization slug with the `i<id>` fallback. Returns 1 ordered, 0 no SaaS
-- plan is active (nothing ordered), -1 the wanted slug is unavailable.
CREATE FUNCTION provision_saas_onboarding(org bigint, project_id bigint, requester bigint, correlation text,
    wanted text DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
    IF pin IS NULL THEN RETURN 0; END IF;
    SELECT o.id,o.active_revision,r.spec,r.plan INTO chosen,chosen_revision,spec,revision_plan
        FROM public.offerings o JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.saas_mode AND r.approved_at IS NOT NULL;
    IF NOT FOUND THEN
        INSERT INTO public.saas_installations(organization,plan,request_id) VALUES ($1,pin,$4);
        INSERT INTO public.saas_audit(organization,attempt,state,request_id) VALUES ($1,0,'queued',$4);
        RETURN 1;
    END IF;
    IF revision_plan IS DISTINCT FROM pin THEN
        RAISE EXCEPTION 'The SaaS offering pins another plan than the active SaaS plan' USING ERRCODE='object_in_use';
    END IF;
    new_id := public.next_cloud_id();
    candidate := $5;
    IF candidate IS NULL THEN
        SELECT o.slug INTO STRICT candidate FROM public.cloud_organizations o WHERE o.id=$1;
    END IF;
    IF NOT public.instance_slug_allowed(candidate) THEN
        IF $5 IS NOT NULL THEN RETURN -1; END IF;
        candidate := 'i'||new_id;
    END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
            candidate||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN
        IF $5 IS NOT NULL THEN RETURN -1; END IF;
        candidate := 'i'||new_id;
        INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
            VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
                candidate||'.'||(spec->'target'->>'address_domain'));
    END IF;
    PERFORM public.enqueue_instance_job(new_id,'apply',1,$3,$4);
    RETURN 1;
END $$;

-- The join of an invited customer (operation key `customer-invitation-<key>`,
-- inside join_customer_invitation) orders nothing; start_customer_setup does.
-- Every other onboarding provisions as before.
CREATE OR REPLACE FUNCTION enqueue_saas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.customer_invitations c
        WHERE NEW.operation_key='customer-invitation-'||c.operation_key AND c.state='invited'
          AND public.customer_invitation_in_progress(c.id)) THEN
        PERFORM public.provision_saas_onboarding(NEW.organization,NEW.project,NEW.principal,
            current_setting('cloud.saas_request',true));
    END IF;
    RETURN NEW;
END $$;

-- Operator side: staff are passed explicitly like operator_archive_onboarded_organization.
-- Returns pending (this call claims the provider invitation), invited, joined
-- or started (replay), revoked or expired (closed), slug, conflict (the key was
-- used with other inputs) or busy (another provider call for it may still run).
CREATE FUNCTION operator_begin_customer_invitation(key text, invitation_name text, invitation_slug text,
    invitation_email text, given text, family text, instance_name text, canonical_issuer text,
    correlation text, actor_issuer text, actor_subject text)
RETURNS TABLE (status text, invitation_id bigint, external_id text, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    new_id bigint;
BEGIN
    canonical_issuer := public.customer_issuer($8);
    invitation_name := public.customer_trim(invitation_name);
    given := public.customer_trim(given);
    family := public.customer_trim(family);
    invitation_email := lower(public.customer_trim(invitation_email) COLLATE "C");
    PERFORM public.expire_customer_invitations($9);
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN
        -- Lock first; each check below is a new statement that sees what
        -- committed while this waited (an organization or instance just created).
        PERFORM public.lock_slug($3);
        IF NOT public.instance_slug_allowed($3) THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM public.cloud_organizations o WHERE o.slug=$3)
           OR EXISTS (SELECT 1 FROM public.instances x WHERE x.slug=$3) THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        new_id := public.next_cloud_id();
        INSERT INTO public.customer_invitations(id,operation_key,name,slug,email,given_name,family_name,
            provider_instance,issuer,state,staff_issuer,staff_subject,request_id,inviting_since,inviting_request)
            VALUES (new_id,$1,$2,$3,$4,$5,$6,$7,$8,'pending',$10,$11,$9,clock_timestamp(),$9)
            ON CONFLICT DO NOTHING;
        IF FOUND THEN
            PERFORM public.customer_event(new_id,NULL,'invite',NULL,'staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'pending'::text,new_id,NULL::text,NULL::text;
            RETURN;
        END IF;
        -- The same key committed meanwhile, or another invitation holds the slug.
        SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
        IF NOT FOUND THEN
            PERFORM public.customer_event(NULL,$1,'rejected','slug_unavailable','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
    END IF;
    IF inv.state IN ('revoked','expired') THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','operation_key_closed','staff',$10,$11,NULL,$9);
        RETURN QUERY SELECT inv.state,inv.id,NULL::text,NULL::text;
        RETURN;
    END IF;
    -- After the join the contact data is erased, so a replay compares the rest.
    IF inv.state IN ('pending','invited') AND (inv.name,inv.slug,inv.email,inv.given_name,inv.family_name,
            inv.provider_instance,inv.issuer) IS DISTINCT FROM ($2,$3,$4,$5,$6,$7,$8)
       OR inv.state IN ('joined','started') AND (inv.name,inv.slug,inv.provider_instance,inv.issuer)
            IS DISTINCT FROM ($2,$3,$7,$8) THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','operation_key_reused','staff',$10,$11,NULL,$9);
        RETURN QUERY SELECT 'conflict'::text,NULL::bigint,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF inv.state='pending' THEN
        IF inv.inviting_since>clock_timestamp()-interval '2 minutes' THEN
            PERFORM public.customer_event(inv.id,NULL,'rejected','provider_call_running','staff',$10,$11,NULL,$9);
            RETURN QUERY SELECT 'busy'::text,inv.id,NULL::text,NULL::text;
            RETURN;
        END IF;
        UPDATE public.customer_invitations SET inviting_since=clock_timestamp(),inviting_request=$9 WHERE id=inv.id;
    END IF;
    RETURN QUERY SELECT inv.state,inv.id,inv.external_id,inv.subject;
END $$;

-- Serialize removal claims, invitation finishes and link writes. Each check
-- after waiting needs a fresh snapshot. Separate lock namespaces keep the
-- order fixed (organization first, then account) even on hash collisions.
CREATE FUNCTION lock_customer_organization(canonical_issuer text, external text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'customer binding needs READ COMMITTED' USING ERRCODE='invalid_transaction_state';
    END IF;
    PERFORM pg_advisory_xact_lock(1131639626,hashtext(public.customer_issuer($1)||':'||$2));
END $$;

-- Covers operator link/reconcile and the insert on first sign-in. The
-- operator binding function maps unique_violation to an audited conflict.
CREATE FUNCTION guard_customer_removal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM public.lock_customer_organization(NEW.issuer,NEW.external_id);
    IF EXISTS (SELECT 1 FROM public.customer_invitations c
        WHERE c.issuer=NEW.issuer AND c.external_id=NEW.external_id
          AND c.removing_since>clock_timestamp()-interval '2 minutes')
       OR EXISTS (SELECT 1 FROM public.identity_account_audit a
          WHERE a.issuer=NEW.issuer AND a.external_id=NEW.external_id AND a.removal_until>clock_timestamp()) THEN
        RAISE unique_violation USING MESSAGE='customer organization removal in progress';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER guard_customer_removal_update BEFORE UPDATE OF external_id,issuer ON identity_organization_links
    FOR EACH ROW WHEN (NEW.external_id IS NOT NULL AND
        (OLD.external_id,OLD.issuer) IS DISTINCT FROM (NEW.external_id,NEW.issuer))
    EXECUTE FUNCTION guard_customer_removal();
CREATE TRIGGER guard_customer_removal BEFORE INSERT ON identity_organization_links
    FOR EACH ROW WHEN (NEW.external_id IS NOT NULL) EXECUTE FUNCTION guard_customer_removal();

-- Records the provider outcome of the invitation call `correlation`: the
-- organization and account, or a failure code. Only a definite answer
-- (success, invalid, conflict, forbidden, rejected, unsupported) ends that
-- call's claim; after an unknown outcome (uncertain, unavailable, a Core
-- timeout) the provider may still finish it. None of them proves that no
-- organization exists (the plugin answers conflict also for one it created in
-- that call), so removals always confirm "nothing there" by a recheck. Returns
-- the recorded state, failed, uncertain, conflict, missing or revoked (revoked
-- or expired while the call ran: its provider organization is due for removal,
-- and a result keeps its provider reference).
CREATE FUNCTION operator_finish_customer_invitation(key text, resolved_external text, resolved_subject text,
    correlation text, actor_issuer text, actor_subject text, failure text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    settled boolean := $2 IS NOT NULL OR $7 IN ('invalid','conflict','forbidden','rejected','unsupported');
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF settled AND inv.inviting_request=$4 THEN
        UPDATE public.customer_invitations SET inviting_since=NULL,inviting_request=NULL WHERE id=inv.id;
    END IF;
    IF $2 IS NOT NULL AND inv.state IN ('pending','revoked','expired') THEN
        PERFORM public.lock_customer_organization(inv.issuer,$2);
        PERFORM pg_advisory_xact_lock(1131639627,hashtext(inv.issuer||':'||$3));
    END IF;
    -- A provider organization or account bound elsewhere is never taken over.
    IF $2 IS NOT NULL AND inv.state IN ('pending','revoked','expired') AND (
       (inv.external_id IS NOT NULL AND (inv.external_id,inv.subject) IS DISTINCT FROM ($2,$3))
       OR EXISTS (SELECT 1 FROM public.identity_organization_links l
           WHERE l.issuer=inv.issuer AND l.external_id=$2)
       OR EXISTS (SELECT 1 FROM public.identity_account_audit a
           WHERE a.issuer=inv.issuer AND a.external_id=$2 AND a.removal_until>clock_timestamp())
       OR EXISTS (SELECT 1 FROM public.customer_invitations c
           WHERE c.id<>inv.id AND c.issuer=inv.issuer AND (c.external_id=$2 OR c.subject=$3))
       OR EXISTS (SELECT 1 FROM public.identities i JOIN public.organization_onboardings r ON r.principal=i.principal
           WHERE public.customer_issuer(i.issuer)=inv.issuer AND i.subject=$3)) THEN
        UPDATE public.customer_invitations SET conflict_external_id=$2 WHERE id=inv.id;
        inv.conflict_external_id := $2;
    ELSIF inv.state IN ('pending','revoked','expired') AND $2 IS NOT NULL THEN
        -- A clean retry may resolve to a different organization.
        inv.conflict_external_id := NULL;
    END IF;
    IF inv.state IN ('revoked','expired') THEN
        -- Whatever this call created must go, also after a confirmed removal.
        UPDATE public.customer_invitations SET provider_cleanup=true,cleanup_recheck_at=NULL,
            next_cleanup_at=coalesce(next_cleanup_at,clock_timestamp()),provider_removed_at=NULL WHERE id=inv.id;
        IF $2 IS NOT NULL AND inv.external_id IS NULL AND inv.conflict_external_id IS NULL THEN
            UPDATE public.customer_invitations SET external_id=$2,subject=$3,conflict_external_id=NULL WHERE id=inv.id;
        END IF;
        PERFORM public.customer_event(inv.id,NULL,'rejected',CASE WHEN $2 IS NULL THEN 'provider_'||coalesce($7,'failed')
            ELSE 'provider_result_after_close' END,'staff',$5,$6,NULL,$4);
        -- revoked: remove it now through this (the inviting) connector;
        -- closed: the result is blocked, so do not call the provider.
        SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=inv.id;
        RETURN CASE WHEN public.customer_cleanup_blocker(inv,inv.provider_instance,inv.issuer) IS NULL
            THEN 'revoked' ELSE 'closed' END;
    END IF;
    IF $2 IS NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','provider_'||coalesce($7,'failed'),'staff',$5,$6,NULL,$4);
        RETURN CASE WHEN settled THEN 'failed' ELSE 'uncertain' END;
    END IF;
    IF inv.state<>'pending' THEN
        IF (inv.external_id,inv.subject)=($2,$3) THEN RETURN inv.state; END IF;
        PERFORM public.customer_event(inv.id,NULL,'rejected','provider_result_differs','staff',$5,$6,NULL,$4);
        RETURN 'conflict';
    END IF;
    IF inv.conflict_external_id IS NOT NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','provider_result_bound_elsewhere','staff',$5,$6,NULL,$4);
        RETURN 'conflict';
    END IF;
    UPDATE public.customer_invitations SET state='invited',external_id=$2,subject=$3,conflict_external_id=NULL
        WHERE id=inv.id;
    PERFORM public.customer_event(inv.id,NULL,'invited',NULL,'staff',$5,$6,NULL,$4);
    RETURN 'invited';
END $$;

-- Why the provider organization of an invitation must not be removed now
-- through this connector. A clear result still requires a removal lease.
CREATE FUNCTION customer_cleanup_blocker(inv public.customer_invitations, instance_name text, canonical_issuer text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT CASE
        WHEN (inv.provider_instance,inv.issuer) IS DISTINCT FROM ($2,public.customer_issuer($3)) THEN 'provider_changed'
        WHEN inv.conflict_external_id IS NOT NULL THEN 'linked_elsewhere'
        WHEN inv.inviting_since>clock_timestamp()-interval '2 minutes' THEN 'provider_call_running'
        WHEN inv.external_id IS NULL THEN 'provider_id_unknown'
        WHEN EXISTS (SELECT 1 FROM public.identity_organization_links l
                JOIN public.cloud_organizations o ON o.id=l.organization
                WHERE l.issuer=inv.issuer AND l.external_id=inv.external_id AND l.state='linked'
                  AND o.archived_at IS NULL AND l.organization IS DISTINCT FROM inv.organization)
            THEN 'linked_elsewhere'
    END;
$$;

-- Newest first, 50 per page; `before` is the last ID of the previous page.
CREATE FUNCTION operator_list_customer_invitations(before bigint, correlation text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE page jsonb;
BEGIN
    PERFORM public.expire_customer_invitations($2);
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id::text,'name',c.name,'slug',c.slug,'email',c.email,
        'state',c.state,'organization',c.organization::text,'externalOrganization',c.external_id,
        'staffSubject',c.staff_subject,'createdAt',extract(epoch FROM c.created_at)::bigint,
        'expiresAt',extract(epoch FROM c.expires_at)::bigint,'providerCleanup',c.provider_cleanup,
        'cleanupHold',h.reason IS NOT NULL,'holdReason',h.reason,'cleanupConfirmed',c.cleanup_confirmed,
        'providerRemoved',c.provider_removed_at IS NOT NULL,'organizationArchived',o.archived_at IS NOT NULL)
        ORDER BY c.id DESC),'[]')
      INTO page
      FROM (SELECT * FROM public.customer_invitations x WHERE $1 IS NULL OR x.id<$1 ORDER BY x.id DESC LIMIT 51) c
      LEFT JOIN public.cloud_organizations o ON o.id=c.organization
      CROSS JOIN LATERAL (SELECT CASE WHEN c.provider_cleanup THEN
          public.customer_cleanup_blocker(c,c.provider_instance,c.issuer) END AS blocker) b
      CROSS JOIN LATERAL (SELECT CASE WHEN b.blocker IN ('linked_elsewhere','provider_id_unknown')
          THEN b.blocker ELSE c.cleanup_hold END AS reason) h;
    RETURN jsonb_build_object('items',page #- '{50}','next',
        CASE WHEN jsonb_array_length(page)>50 THEN page->49->>'id' END);
END $$;

-- The stored inputs of a pending invitation (a retry under its own key).
CREATE FUNCTION operator_read_customer_invitation(invitation_id bigint)
RETURNS TABLE (operation_key text, name text, slug text, email text, given_name text, family_name text, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT c.operation_key,c.name,c.slug,c.email,c.given_name,c.family_name,c.state
    FROM public.customer_invitations c WHERE c.id=$1;
$$;

-- Revokes an unjoined invitation (slug free, contact data erased, account no
-- longer admitted) and marks its provider organization for removal; a joined
-- one only once its organization is archived. A revoked or expired invitation
-- repeats a pending removal; a confirmed one stays confirmed. `deliberate`:
-- staff confirmed removing verified accounts (lifts cleanup_hold and stays
-- until the removal succeeds). Returns missing, joined (refused), or the state
-- with the key, whether a removal is pending, whether it may remove verified
-- accounts, and what blocks it through this connector.
CREATE FUNCTION operator_revoke_customer_invitation(invitation_id bigint, correlation text,
    actor_issuer text, actor_subject text, instance_name text, canonical_issuer text, deliberate boolean)
RETURNS TABLE (status text, operation_key text, cleanup boolean, confirmed boolean, blocker text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    reason text;
BEGIN
    PERFORM public.expire_customer_invitations($2,$1);
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'missing'::text,NULL::text,false,false,NULL::text;
        RETURN;
    END IF;
    IF inv.state IN ('joined','started') THEN
        IF NOT EXISTS (SELECT 1 FROM public.cloud_organizations o
                WHERE o.id=inv.organization AND o.archived_at IS NOT NULL) THEN
            PERFORM public.customer_event(inv.id,NULL,'rejected','revoke_after_join','staff',$3,$4,NULL,$2);
            RETURN QUERY SELECT 'joined'::text,NULL::text,false,false,NULL::text;
            RETURN;
        END IF;
        IF NOT inv.provider_cleanup AND inv.provider_removed_at IS NULL THEN
            UPDATE public.customer_invitations SET provider_cleanup=true,next_cleanup_at=clock_timestamp() WHERE id=inv.id;
            PERFORM public.customer_event(inv.id,NULL,'cleanup','organization_archived','staff',$3,$4,NULL,$2);
        END IF;
    ELSIF inv.state IN ('pending','invited') THEN
        UPDATE public.customer_invitations SET state='revoked',email=NULL,given_name=NULL,family_name=NULL,
            provider_cleanup=true,next_cleanup_at=clock_timestamp() WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'revoked',NULL,'staff',$3,$4,NULL,$2);
    END IF;
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1;
    -- A foreign account is never overridden; the confirmation lifts only a
    -- verified-account hold.
    IF $7 AND inv.provider_cleanup AND NOT inv.cleanup_confirmed
       AND inv.cleanup_hold IS DISTINCT FROM 'foreign_account' THEN
        UPDATE public.customer_invitations SET cleanup_confirmed=true,next_cleanup_at=clock_timestamp(),
            cleanup_hold=NULLIF(cleanup_hold,'verified_account') WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'cleanup','verified_account_confirmed','staff',$3,$4,NULL,$2);
        inv.cleanup_confirmed := true;
    END IF;
    reason := CASE WHEN inv.provider_cleanup THEN public.customer_cleanup_blocker(inv,$5,$6) END;
    IF reason IS NOT NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'remove_failed',reason,'staff',$3,$4,NULL,$2);
    END IF;
    RETURN QUERY SELECT inv.state,inv.operation_key,inv.provider_cleanup,inv.cleanup_confirmed,reason;
END $$;

-- Staff have checked the unknown organization at the provider. This
-- acknowledges manual work only. A late invitation result reopens cleanup.
CREATE FUNCTION operator_reconcile_customer_invitation(invitation_id bigint, correlation text,
    actor_issuer text, actor_subject text, instance_name text, canonical_issuer text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF inv.state NOT IN ('revoked','expired') OR NOT inv.provider_cleanup
       OR public.customer_cleanup_blocker(inv,$5,$6) IS DISTINCT FROM 'provider_id_unknown' THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','reconciliation_unavailable','staff',$3,$4,NULL,$2);
        RETURN false;
    END IF;
    UPDATE public.customer_invitations SET provider_cleanup=false,next_cleanup_at=NULL,cleanup_confirmed=false,
        inviting_request=NULL,inviting_since=NULL WHERE id=inv.id;
    PERFORM public.customer_event(inv.id,NULL,'reconciled','provider_id_unknown','staff',$3,$4,NULL,$2);
    RETURN true;
END $$;

-- Commit this claim immediately before calling the provider. Batch rows
-- are hints only. Staff can retry holds and early observations, whereas the
-- sweep must still be due. Two minutes exceeds the 30 second RPC deadline.
CREATE FUNCTION operator_claim_customer_cleanup(invitation_id bigint, correlation text,
    instance_name text, canonical_issuer text, actor_issuer text, actor_subject text)
RETURNS TABLE (operation_key text, confirmed boolean, lease_expires_at timestamptz, expected_external text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND OR NOT inv.provider_cleanup OR inv.external_id IS NULL THEN RETURN; END IF;
    PERFORM public.lock_customer_organization(inv.issuer,inv.external_id);
    IF public.customer_cleanup_blocker(inv,$3,$4) IS NOT NULL
       OR inv.removing_since>clock_timestamp()-interval '2 minutes'
       OR ($6 IS NULL AND (inv.cleanup_hold IS NOT NULL OR inv.cleanup_recheck_at>clock_timestamp()
                   OR inv.next_cleanup_at>clock_timestamp())) THEN RETURN; END IF;
    -- An abandoned claim has an unknown outcome. Start the absence check over.
    UPDATE public.customer_invitations SET removing_request=$2,removing_since=clock_timestamp(),
        cleanup_recheck_at=CASE WHEN inv.removing_since IS NULL THEN inv.cleanup_recheck_at END
        WHERE id=inv.id RETURNING removing_since INTO inv.removing_since;
    PERFORM public.customer_event(inv.id,NULL,'cleanup_requested',inv.external_id,
        CASE WHEN $6 IS NULL THEN 'system' ELSE 'staff' END,$5,$6,NULL,$2);
    RETURN QUERY SELECT inv.operation_key,inv.cleanup_confirmed,inv.removing_since+interval '2 minutes',inv.external_id;
END $$;

-- Unmarked UNAVAILABLE and ABORTED on a mutation decode as uncertain.
-- provider_unavailable is the explicit no-write read failure. Unknown codes
-- (including a mismatched response) conservatively retain the fence.
CREATE FUNCTION removal_no_write(code text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT $1 IN ('verified_account','foreign_account','removal_unguarded','linked_elsewhere',
        'lease_too_short','guard_unavailable','provider_unavailable','provider_invalid','provider_rejected',
        'provider_not_found','provider_forbidden','provider_stale','provider_conflict','provider_unsupported');
$$;

-- Outcome of one provider removal: the organization and whether the plugin
-- removed it (false: it saw none), or a failure code. `verified_account`,
-- `foreign_account` (plugin refusals, nothing written) and `removal_unguarded`
-- (the plugin does not advertise removal_guard, so Core called nothing) hold
-- the cleanup for staff; other failures back off (an uncertain one is
-- confirmed by the next removal and its recheck). The cleanup ends only
-- through the inviting provider, while no invitation call can create the
-- organization again (no claim, or one older than two minutes), and once the
-- removal is confirmed: removed, or nothing seen again at cleanup_recheck_at,
-- set five minutes after the first "nothing there" (always only a snapshot).
-- Returns whether the cleanup is still pending. NULL staff is the sweep.
CREATE FUNCTION operator_customer_invitation_removed(invitation_id bigint, removed_external text, removed boolean,
    failure text, correlation text, actor_issuer text, actor_subject text, instance_name text, canonical_issuer text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    who text := CASE WHEN $7 IS NULL THEN 'system' ELSE 'staff' END;
    failed boolean := $2 IS NULL OR $3 IS NULL OR $4 IS NOT NULL;
    reason text;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    -- A delayed response must never consume a newer lease or its evidence.
    IF inv.removing_request IS NULL OR inv.removing_request IS DISTINCT FROM $5
       OR inv.removing_since<=clock_timestamp()-interval '2 minutes'
       OR (inv.provider_instance,inv.issuer) IS DISTINCT FROM ($8,public.customer_issuer($9)) THEN
        PERFORM public.customer_event(inv.id,NULL,'cleanup_discarded','stale_lease',who,$6,$7,NULL,$5);
        RETURN inv.provider_cleanup;
    END IF;
    IF $2 IS NOT NULL AND $2 IS DISTINCT FROM inv.external_id THEN
        failure := 'organization_mismatch';
        failed := true;
    END IF;
    -- A timeout can leave the provider executing the delete. Fence links
    -- and subsequent attempts until expiry unless the outcome is definite.
    IF NOT failed OR public.removal_no_write($4) THEN
        UPDATE public.customer_invitations SET removing_request=NULL,removing_since=NULL WHERE id=inv.id;
    END IF;
    -- A refusal or unknown result invalidates the first absence, even if a
    -- link that appeared during the call now blocks further removals.
    IF inv.cleanup_recheck_at IS NOT NULL AND failed THEN
        UPDATE public.customer_invitations SET cleanup_recheck_at=NULL WHERE id=inv.id;
    END IF;
    reason := public.customer_cleanup_blocker(inv,$8,$9);
    IF reason IS NOT NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'remove_failed',reason,who,$6,$7,NULL,$5);
        RETURN inv.provider_cleanup;
    END IF;
    IF failed THEN
        -- A verified-account refusal of a call without the stored confirmation
        -- (staff confirmed during the RPC) is retried with it, never held.
        IF $4 IN ('verified_account','foreign_account','removal_unguarded')
           AND NOT ($4='verified_account' AND inv.cleanup_confirmed) THEN
            -- customer_event counts consecutive identical refusals on one row.
            IF inv.provider_cleanup THEN
                UPDATE public.customer_invitations SET cleanup_hold=$4 WHERE id=inv.id;
                PERFORM public.customer_event(inv.id,NULL,'remove_failed',$4,who,$6,$7,NULL,$5);
            END IF;
            RETURN inv.provider_cleanup;
        END IF;
        PERFORM public.customer_event(inv.id,NULL,'remove_failed',coalesce($4,'provider_failed'),who,$6,$7,NULL,$5);
        IF inv.provider_cleanup THEN
            UPDATE public.customer_invitations SET cleanup_attempts=least(cleanup_attempts+1,30),
                next_cleanup_at=clock_timestamp()+least(interval '1 minute'*2^least(cleanup_attempts,6),interval '1 hour')
                WHERE id=inv.id;
        END IF;
        RETURN inv.provider_cleanup;
    END IF;
    PERFORM public.customer_event(inv.id,NULL,'removed',CASE WHEN $3 THEN $2 ELSE 'absent:'||$2 END,who,$6,$7,NULL,$5);
    IF NOT inv.provider_cleanup THEN RETURN false; END IF;
    -- The provider no longer refuses: the sweep may continue.
    IF inv.cleanup_hold IS NOT NULL THEN
        UPDATE public.customer_invitations SET cleanup_hold=NULL WHERE id=inv.id;
    END IF;
    -- A lock wait while recording the result cannot age an early observation.
    IF $3 OR inv.cleanup_recheck_at<=inv.removing_since THEN
        UPDATE public.customer_invitations SET provider_cleanup=false,cleanup_recheck_at=NULL,cleanup_hold=NULL,
            cleanup_confirmed=false,cleanup_attempts=0,next_cleanup_at=NULL,provider_removed_at=clock_timestamp(),
            inviting_since=NULL,inviting_request=NULL WHERE id=inv.id;
        RETURN false;
    END IF;
    IF inv.cleanup_recheck_at IS NULL THEN
        UPDATE public.customer_invitations SET next_cleanup_at=NULL,cleanup_recheck_at=inv.removing_since+interval '5 minutes'
            WHERE id=inv.id;
    END IF;
    RETURN true;
END $$;

-- Invitations whose provider organization the cleanup sweep may remove now:
-- marked, invited through this connector, not linked to another live Core
-- organization, not held for a verified account, no invitation call running,
-- recheck and backoff due; the longest-waiting first.
CREATE FUNCTION operator_customer_invitation_cleanups(instance_name text, canonical_issuer text)
RETURNS TABLE (invitation_id bigint, operation_key text, confirmed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT c.id,c.operation_key,c.cleanup_confirmed FROM public.customer_invitations c
    WHERE c.provider_cleanup AND c.cleanup_hold IS NULL AND public.customer_cleanup_blocker(c,$1,$2) IS NULL
      AND (c.removing_since IS NULL OR c.removing_since<=clock_timestamp()-interval '2 minutes')
      AND (c.cleanup_recheck_at IS NULL OR c.cleanup_recheck_at<=clock_timestamp())
      AND (c.next_cleanup_at IS NULL OR c.next_cleanup_at<=clock_timestamp())
    ORDER BY coalesce(c.cleanup_recheck_at,c.next_cleanup_at,c.created_at),c.id LIMIT 20;
$$;

-- Raw account invitation and removal: `requested` before the provider call,
-- then `applied` or `failed` under the same request ID.
CREATE FUNCTION operator_audit_identity_account(correlation text, instance_name text, canonical_issuer text,
    actor_issuer text, actor_subject text, account_operation text, key text, result text, external text,
    confirmed boolean, code text)
RETURNS TABLE (blocker text, expected_external text, lease_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    canonical_issuer := public.customer_issuer($3);
    IF $6='remove' AND $8='requested' THEN
        -- Only the plugin knows its derivation secret. Require one unambiguous
        -- successful invitation through this connector before deleting by key.
        SELECT min(a.external_id) INTO expected_external FROM public.identity_account_audit a
            WHERE a.issuer=$3 AND a.provider_instance=$2 AND a.provisioning_key=$7
              AND a.operation='invite' AND a.outcome='applied'
            HAVING count(DISTINCT a.external_id)=1;
        IF expected_external IS NULL THEN
            blocker := 'provider_id_unknown';
        ELSE
            PERFORM public.lock_customer_organization($3,expected_external);
            IF EXISTS (SELECT 1 FROM public.identity_organization_links l
                       WHERE l.issuer=$3 AND l.external_id=expected_external)
               OR EXISTS (SELECT 1 FROM public.customer_invitations c
                       WHERE c.issuer=$3 AND c.external_id=expected_external) THEN
                blocker := 'linked_elsewhere';
            ELSIF EXISTS (SELECT 1 FROM public.identity_account_audit a
                       WHERE a.issuer=$3 AND a.external_id=expected_external AND a.removal_until>clock_timestamp()) THEN
                blocker := 'removal_in_progress';
            ELSE
                lease_expires_at := clock_timestamp()+interval '2 minutes';
            END IF;
        END IF;
        INSERT INTO public.identity_account_audit(request_id,provider_instance,issuer,staff_issuer,staff_subject,
            operation,provisioning_key,outcome,external_id,allow_verified_accounts,result_code,removal_until,finished_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,CASE WHEN blocker IS NULL THEN 'requested' ELSE 'failed' END,
                expected_external,$10,blocker,lease_expires_at,CASE WHEN blocker IS NOT NULL THEN clock_timestamp() END);
    ELSE
        INSERT INTO public.identity_account_audit AS a(request_id,provider_instance,issuer,staff_issuer,staff_subject,
            operation,provisioning_key,outcome,external_id,allow_verified_accounts,result_code,finished_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $8<>'requested' THEN clock_timestamp() END)
        ON CONFLICT (request_id) DO UPDATE SET outcome=EXCLUDED.outcome,
            external_id=coalesce(a.external_id,EXCLUDED.external_id),
            removal_until=CASE WHEN $8<>'applied' AND NOT coalesce(public.removal_no_write($11),false)
                               THEN a.removal_until END,
            result_code=EXCLUDED.result_code,finished_at=clock_timestamp()
            WHERE a.outcome='requested' AND EXCLUDED.outcome<>'requested' AND a.operation=$6
              AND a.provisioning_key=$7 AND a.provider_instance=$2 AND a.issuer=$3;
    END IF;
    RETURN NEXT;
END $$;

-- Account admission beyond the home organization: a provider organization the
-- Core binds (linked, organization not archived) or that holds an open
-- invitation. After the join only the link counts, so a detach or an archive
-- ends the admission.
CREATE FUNCTION account_organization_admitted(canonical_issuer text, external text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.identity_organization_links l
            JOIN public.cloud_organizations o ON o.id=l.organization
            WHERE l.issuer=public.customer_issuer($1) AND l.external_id=$2
              AND l.state='linked' AND o.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM public.customer_invitations c
            WHERE c.issuer=public.customer_issuer($1) AND c.external_id=$2
              AND c.state='invited' AND c.expires_at>clock_timestamp());
$$;

-- The verified account's principal, if it has one.
CREATE FUNCTION customer_principal() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.principal FROM public.identities i
    WHERE i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true);
$$;

-- Customer side, under spitzli_api with the verified identity bound. A joined
-- or started invitation reports its organization only while the account is
-- still a member of it and the organization is not archived.
CREATE FUNCTION customer_invitation()
RETURNS TABLE (invitation_name text, invitation_slug text, invitation_state text, org bigint,
    project_id bigint, provisioning text, caller_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT c.name,c.slug,c.state,c.organization,r.project,
        CASE WHEN c.state='started' THEN public.onboarding_saas_state(c.organization) END,m.role
    FROM public.customer_invitations c
    LEFT JOIN public.organization_onboardings r ON r.organization=c.organization
    LEFT JOIN public.cloud_organizations o ON o.id=c.organization
    LEFT JOIN public.organization_memberships m
        ON m.organization=c.organization AND m.principal=public.customer_principal()
    WHERE c.issuer=public.customer_issuer(current_setting('cloud.issuer',true))
      AND c.subject=current_setting('cloud.subject',true)
      AND ((c.state='invited' AND c.expires_at>clock_timestamp())
        OR (c.state IN ('joined','started') AND o.archived_at IS NULL AND m.role IS NOT NULL));
$$;

-- First sign-in: the invited account becomes owner of a new Core organization
-- bound to its provider organization. After that, a join only reports the state
-- and never onboards again. Status: 1 joined, 2 already joined, -1 slug taken,
-- 0 the account already onboarded another organization, -2 its organization
-- chain is broken, -3 the token's organization or email differs from the
-- invitation or the provider organization is linked elsewhere. No row when the
-- verified identity holds no open invitation. A refused onboarding is rolled
-- back (no principal or identity stays); the refusal is recorded as an event.
CREATE FUNCTION join_customer_invitation(candidate_principal bigint, candidate_org bigint,
    candidate_workspace bigint, candidate_project bigint, owner_email text, token_organization text,
    correlation text)
RETURNS TABLE (status integer, organization_id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    outcome integer;
    org_id bigint;
    reason text;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.issuer=public.customer_issuer(current_setting('cloud.issuer',true))
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('invited','joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF inv.state<>'invited' THEN
        RETURN QUERY SELECT 2,inv.organization;
        RETURN;
    END IF;
    -- Serialize with operator link completion before checking ownership. A
    -- separate statement at READ COMMITTED sees the winner after a lock wait.
    PERFORM public.lock_customer_organization(inv.issuer,inv.external_id);
    PERFORM pg_advisory_xact_lock(1131639627,hashtext(inv.issuer||':'||inv.subject));
    IF inv.expires_at<=clock_timestamp() THEN
        PERFORM public.expire_customer_invitations($7,inv.id);
        RETURN;
    END IF;
    -- The email is printable ASCII on both sides (Core and plugin); compare it
    -- lower-cased in ASCII only, as Core stores it.
    reason := CASE
        WHEN $6 IS DISTINCT FROM inv.external_id THEN 'token_organization_differs'
        WHEN translate($5,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') IS DISTINCT FROM inv.email
            THEN 'token_email_differs'
        WHEN EXISTS (SELECT 1 FROM public.identity_organization_links l
            WHERE l.issuer=inv.issuer AND l.external_id=inv.external_id) THEN 'provider_organization_linked_elsewhere'
    END;
    IF reason IS NULL THEN
        BEGIN
            PERFORM set_config('cloud.customer_invitation',inv.id::text,true);
            SELECT o.status,o.organization_id INTO outcome,org_id FROM public.onboard_organization($1,$2,$3,$4,
                'customer-invitation-'||inv.operation_key,sha256(convert_to(inv.operation_key,'UTF8')),
                inv.name,inv.slug,inv.name,left(inv.name,80),$5,$7) o;
            PERFORM set_config('cloud.customer_invitation','',true);
            IF outcome IS NULL OR outcome IN (-2,-1,0) THEN
                RAISE EXCEPTION 'customer join refused' USING ERRCODE='P0C01';
            END IF;
        EXCEPTION WHEN SQLSTATE 'P0C01' THEN
            NULL; -- undo the refused onboarding; `outcome` keeps the reason
        END;
        IF outcome IS NULL THEN RETURN; END IF;
        reason := CASE outcome WHEN -1 THEN 'slug_taken' WHEN 0 THEN 'account_onboarded_another_organization'
            WHEN -2 THEN 'onboarding_chain_broken' END;
        IF reason IS NULL THEN outcome := 1; END IF;
    END IF;
    IF reason IS NOT NULL THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected',reason,'account',NULL,NULL,public.customer_principal(),$7);
        RETURN QUERY SELECT CASE WHEN outcome IN (-2,-1,0) THEN outcome ELSE -3 END,NULL::bigint;
        RETURN;
    END IF;
    -- The contact's names are no longer needed; the email stays until the archive.
    UPDATE public.customer_invitations SET state='joined',organization=org_id,given_name=NULL,family_name=NULL
        WHERE id=inv.id;
    INSERT INTO public.identity_organization_links(organization,provider_instance,issuer,revision,
        provisioning_key,provisioning_name,external_id,external_name,state,request_id)
        VALUES (org_id,inv.provider_instance,inv.issuer,1,'organization-invite-customer-'||inv.operation_key,
            inv.name||' · '||inv.slug,inv.external_id,inv.name,'linked',$7);
    -- The link is the invited account's own act; staff columns name that account.
    INSERT INTO public.identity_organization_link_audit(request_id,organization,provider_instance,issuer,
        staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
        VALUES ($7,org_id,inv.provider_instance,inv.issuer,current_setting('cloud.issuer',true),inv.subject,
            'link','applied',inv.external_id,clock_timestamp());
    PERFORM public.customer_event(inv.id,NULL,'joined',NULL,'account',NULL,NULL,public.customer_principal(),$7);
    RETURN QUERY SELECT outcome,org_id;
END $$;

-- Start: one SaaS setup per invitation, by the invited account while it owns or
-- administers the organization. 1 started, 2 replay (a usable instance or
-- installation exists), -2 the chain is broken or the role is gone, -6 no SaaS
-- plan is active, -7 the invited slug is unavailable, -8 the SaaS instance is
-- being deleted, -9 the SaaS offering pins another plan (nothing ordered).
-- A deleted instance is no setup, also after a start.
CREATE FUNCTION start_customer_setup(correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    caller bigint := public.customer_principal();
    caller_role text;
    receipt public.organization_onboardings%ROWTYPE;
    chained boolean;
    ordered integer;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.issuer=public.customer_issuer(current_setting('cloud.issuer',true))
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Lock the organization first (0036); lock_cloud_organization reads the role
    -- afterwards in its own statement, so a role change that committed while
    -- this waited counts.
    caller_role := public.lock_cloud_organization(inv.organization);
    SELECT r.* INTO receipt FROM public.organization_onboardings r
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=r.organization
        JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
        WHERE r.organization=inv.organization AND r.principal=caller;
    chained := FOUND;
    IF NOT chained OR caller_role IS NULL OR caller_role NOT IN ('owner','admin') THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','start_onboarding_chain_broken','account',NULL,NULL,caller,$1);
        RETURN -2;
    END IF;
    IF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND f.saas_mode AND x.state NOT IN ('deleting','deleted'))
       OR EXISTS (SELECT 1 FROM public.saas_installations s WHERE s.organization=inv.organization) THEN
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
    ELSIF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND f.saas_mode AND x.state='deleting') THEN
        ordered := -8;
    ELSE
        BEGIN
            PERFORM set_config('cloud.customer_invitation',inv.id::text,true);
            ordered := public.provision_saas_onboarding(receipt.organization,receipt.project,caller,$1,inv.slug);
            PERFORM set_config('cloud.customer_invitation','',true);
        EXCEPTION WHEN object_in_use THEN
            ordered := -9;
        END;
        ordered := CASE ordered WHEN 0 THEN -6 WHEN -1 THEN -7 ELSE ordered END;
    END IF;
    IF ordered<0 THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected',CASE ordered WHEN -6 THEN 'start_no_saas_plan'
            WHEN -7 THEN 'start_slug_unavailable' WHEN -8 THEN 'start_instance_deleting'
            ELSE 'start_saas_plan_mismatch' END,'account',NULL,NULL,caller,$1);
        RETURN ordered;
    END IF;
    IF ordered=1 THEN
        UPDATE public.customer_invitations SET state='started' WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'started',NULL,'account',NULL,NULL,caller,$1);
    END IF;
    RETURN ordered;
END $$;

REVOKE ALL ON FUNCTION customer_trim(text), customer_invitation_in_progress(bigint), lock_slug(text), customer_slug_held(text),
    customer_event(bigint,text,text,text,text,text,text,bigint,text), erase_archived_customer_contact(),
    expire_customer_invitations(text), expire_customer_invitations(text,bigint), provision_saas_onboarding(bigint,bigint,bigint,text,text),
    operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text,text),
    operator_list_customer_invitations(bigint,text), operator_read_customer_invitation(bigint),
    operator_revoke_customer_invitation(bigint,text,text,text,text,text,boolean),
    lock_customer_organization(text,text), guard_customer_removal(), removal_no_write(text),
    operator_reconcile_customer_invitation(bigint,text,text,text,text,text),
    operator_claim_customer_cleanup(bigint,text,text,text,text,text),
    operator_customer_invitation_removed(bigint,text,boolean,text,text,text,text,text,text),
    operator_customer_invitation_cleanups(text,text), customer_issuer(text), normalize_organization_issuer(),
    customer_cleanup_blocker(customer_invitations,text,text),
    operator_audit_identity_account(text,text,text,text,text,text,text,text,text,boolean,text),
    account_organization_admitted(text,text), customer_principal(),
    customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text,text),
    start_customer_setup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text,text),
    start_customer_setup(text), account_organization_admitted(text,text) TO spitzli_api;
