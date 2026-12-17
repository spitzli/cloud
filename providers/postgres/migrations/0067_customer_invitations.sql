-- Operator invitations of customer companies (Pachtify360 target note, rule 9).
-- Staff invite a company: the identity plugin creates its provider organization
-- and first account under the provisioning key `organization-invite-customer-`
-- plus the invitation key (a key space the raw invitation routes cannot reach,
-- and that the link keeps, so a later re-provision finds the same organization).
-- That account's first sign-in runs onboard_organization with it as owner and
-- binds the Core organization to the provider organization. The SaaS instance is
-- ordered only when the customer starts the setup. The verified token's issuer
-- and subject (cloud.issuer, cloud.subject) select the invitation, never a body.
-- `issuer` is the identity plugin's normalized issuer (trailing slash), as in
-- identity_organization_links; account tokens compare without that slash.
CREATE TABLE customer_invitations (
    id bigint PRIMARY KEY CHECK (id>0),
    operation_key text NOT NULL UNIQUE CHECK (operation_key ~ '^[0-9a-f]{32}$'),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    -- Organization and instance slug, reserved while pending, invited or joined
    -- (customer_slug_held); afterwards the organization and instance hold it.
    slug text NOT NULL,
    -- Contact data; erased when the invitation is revoked or expires.
    email text CHECK (char_length(email) BETWEEN 3 AND 200 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
    given_name text CHECK (char_length(btrim(given_name)) BETWEEN 1 AND 100),
    family_name text CHECK (char_length(btrim(family_name)) BETWEEN 1 AND 100),
    provider_instance text NOT NULL CHECK (provider_instance ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
    external_id text CHECK (octet_length(external_id) BETWEEN 1 AND 256),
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
    -- Set while a provider invitation call may be in flight (begin → finish).
    inviting_since timestamptz,
    -- The provider organization of a revoked invitation still needs removal.
    provider_cleanup boolean NOT NULL DEFAULT false,
    UNIQUE (issuer,external_id),
    UNIQUE (issuer,subject),
    CHECK ((external_id IS NULL) = (subject IS NULL)),
    CHECK (state<>'pending' OR external_id IS NULL),
    CHECK (state NOT IN ('invited','joined','started') OR external_id IS NOT NULL),
    CHECK ((state IN ('joined','started')) = (organization IS NOT NULL)),
    CHECK (state IN ('revoked','expired') OR (email IS NOT NULL AND given_name IS NOT NULL AND family_name IS NOT NULL)),
    CHECK (state NOT IN ('revoked','expired') OR (email IS NULL AND given_name IS NULL AND family_name IS NULL)),
    CHECK (state='revoked' OR NOT provider_cleanup)
);
CREATE UNIQUE INDEX customer_invitations_open_slug ON customer_invitations (slug)
    WHERE state IN ('pending','invited','joined');

CREATE TABLE customer_invitation_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invitation bigint NOT NULL REFERENCES customer_invitations,
    action text NOT NULL CHECK (action IN ('invite','invited','joined','started','rejected','revoked','removed','expired')),
    -- Why an operation was rejected, or the removed provider organization.
    detail text CHECK (char_length(detail) BETWEEN 1 AND 256),
    staff_issuer text,
    staff_subject text,
    -- The invited account's principal, once it has one. Events without staff
    -- and principal are the invited account (customer_invitations.subject) or Core.
    principal bigint REFERENCES principals,
    request_id text CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((staff_issuer IS NULL) = (staff_subject IS NULL)),
    CHECK (staff_subject IS NULL OR principal IS NULL),
    CHECK (action='expired' OR request_id IS NOT NULL)
);
CREATE INDEX customer_invitation_events_invitation ON customer_invitation_events (invitation,id);

-- Raw identity account operations (POST/DELETE identity-organizations/invitations).
CREATE TABLE identity_account_audit (
    request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    provider_instance text NOT NULL,
    issuer text NOT NULL,
    staff_issuer text NOT NULL,
    staff_subject text NOT NULL,
    operation text NOT NULL CHECK (operation IN ('invite','remove')),
    provisioning_key text NOT NULL CHECK (char_length(provisioning_key) BETWEEN 1 AND 200),
    outcome text NOT NULL CHECK (outcome IN ('requested','applied','failed')),
    external_id text,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz
);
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

-- The invitation an account-side function is working on may use its own slug.
-- Only join and start set cloud.customer_invitation, and only for the invited
-- account's own verified identity.
CREATE FUNCTION customer_invitation_in_progress(invitation_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.customer_invitations c
        WHERE c.id=$1 AND c.id::text=current_setting('cloud.customer_invitation',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/'));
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

-- Unjoined invitations end after expires_at: the slug is free, the contact data erased.
-- Runs on every invitation read and write and periodically from config-serve
-- (`correlation` names that sweep); returns how many invitations expired.
CREATE FUNCTION expire_customer_invitations(correlation text DEFAULT NULL) RETURNS bigint
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH expired AS (
        UPDATE public.customer_invitations SET state='expired',email=NULL,given_name=NULL,family_name=NULL
        WHERE state IN ('pending','invited') AND expires_at<=clock_timestamp() RETURNING id),
    recorded AS (
        INSERT INTO public.customer_invitation_events(invitation,action,request_id)
        SELECT id,'expired',$1 FROM expired RETURNING 1)
    SELECT count(*) FROM recorded;
$$;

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
-- Returns pending (call the provider), invited/joined/started (replay),
-- revoked/expired, slug or conflict.
CREATE FUNCTION operator_begin_customer_invitation(key text, invitation_name text, invitation_slug text,
    invitation_email text, given text, family text, instance_name text, canonical_issuer text,
    correlation text, actor_issuer text, actor_subject text)
RETURNS TABLE (status text, invitation_id bigint, external_id text, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    new_id bigint;
BEGIN
    PERFORM public.expire_customer_invitations();
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN
        -- Lock first; each check below is a new statement that sees what
        -- committed while this waited (an organization or instance just created).
        PERFORM public.lock_slug($3);
        IF NOT public.instance_slug_allowed($3) THEN
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        IF EXISTS (SELECT 1 FROM public.cloud_organizations o WHERE o.slug=$3)
           OR EXISTS (SELECT 1 FROM public.instances x WHERE x.slug=$3) THEN
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        new_id := public.next_cloud_id();
        INSERT INTO public.customer_invitations(id,operation_key,name,slug,email,given_name,family_name,
            provider_instance,issuer,state,staff_issuer,staff_subject,request_id,inviting_since)
            VALUES (new_id,$1,$2,$3,$4,$5,$6,$7,$8,'pending',$10,$11,$9,clock_timestamp())
            ON CONFLICT DO NOTHING;
        IF FOUND THEN
            INSERT INTO public.customer_invitation_events(invitation,action,staff_issuer,staff_subject,request_id)
                VALUES (new_id,'invite',$10,$11,$9);
            RETURN QUERY SELECT 'pending'::text,new_id,NULL::text,NULL::text;
            RETURN;
        END IF;
        -- The same key committed meanwhile.
        SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
        IF NOT FOUND THEN
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
    END IF;
    IF inv.state IN ('revoked','expired') THEN
        RETURN QUERY SELECT inv.state,inv.id,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF (inv.name,inv.slug,inv.email,inv.given_name,inv.family_name,inv.provider_instance,inv.issuer)
        IS DISTINCT FROM ($2,$3,$4,$5,$6,$7,$8) THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected','operation key reused with other inputs',$10,$11,$9);
        RETURN QUERY SELECT 'conflict'::text,NULL::bigint,NULL::text,NULL::text;
        RETURN;
    END IF;
    IF inv.state='pending' THEN
        UPDATE public.customer_invitations SET inviting_since=clock_timestamp() WHERE id=inv.id;
    END IF;
    RETURN QUERY SELECT inv.state,inv.id,inv.external_id,inv.subject;
END $$;

-- Records the provider outcome of one invitation call. A NULL organization is
-- a refused or unknown provider result (`failure`). Returns the recorded
-- state, `failed`, `conflict`, `missing` or `revoked`: the invitation was
-- revoked while the call ran, so its provider organization must be removed.
CREATE FUNCTION operator_finish_customer_invitation(key text, resolved_external text, resolved_subject text,
    correlation text, actor_issuer text, actor_subject text, failure text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    UPDATE public.customer_invitations SET inviting_since=NULL WHERE id=inv.id;
    IF $2 IS NULL THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected',left('provider: '||coalesce($7,'failed'),256),$5,$6,$4);
        RETURN 'failed';
    END IF;
    IF inv.state='revoked' THEN
        UPDATE public.customer_invitations SET provider_cleanup=true WHERE id=inv.id;
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected','provider result after revoke',$5,$6,$4);
        RETURN 'revoked';
    END IF;
    IF inv.state<>'pending' THEN
        IF (inv.external_id,inv.subject)=($2,$3) THEN RETURN inv.state; END IF;
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected','provider returned another organization or account',$5,$6,$4);
        RETURN 'conflict';
    END IF;
    -- A provider organization or account bound elsewhere is never taken over.
    IF EXISTS (SELECT 1 FROM public.identity_organization_links l WHERE l.issuer=inv.issuer AND l.external_id=$2)
       OR EXISTS (SELECT 1 FROM public.customer_invitations c
           WHERE c.issuer=inv.issuer AND (c.external_id=$2 OR c.subject=$3))
       OR EXISTS (SELECT 1 FROM public.identities i JOIN public.organization_onboardings r ON r.principal=i.principal
           WHERE rtrim(i.issuer,'/')=rtrim(inv.issuer,'/') AND i.subject=$3) THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected','provider organization or account bound elsewhere',$5,$6,$4);
        RETURN 'conflict';
    END IF;
    UPDATE public.customer_invitations SET state='invited',external_id=$2,subject=$3 WHERE id=inv.id;
    INSERT INTO public.customer_invitation_events(invitation,action,staff_issuer,staff_subject,request_id)
        VALUES (inv.id,'invited',$5,$6,$4);
    RETURN 'invited';
END $$;

-- Newest first, 50 per page; `before` is the last ID of the previous page.
CREATE FUNCTION operator_list_customer_invitations(before bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE page jsonb;
BEGIN
    PERFORM public.expire_customer_invitations();
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id::text,'name',c.name,'slug',c.slug,'email',c.email,
        'state',c.state,'organization',c.organization::text,'externalOrganization',c.external_id,
        'staffSubject',c.staff_subject,'createdAt',extract(epoch FROM c.created_at)::bigint,
        'expiresAt',extract(epoch FROM c.expires_at)::bigint,'providerCleanup',c.provider_cleanup)
        ORDER BY c.id DESC),'[]')
      INTO page
      FROM (SELECT * FROM public.customer_invitations x WHERE $1 IS NULL OR x.id<$1 ORDER BY x.id DESC LIMIT 51) c;
    RETURN jsonb_build_object('items',page #- '{50}','next',
        CASE WHEN jsonb_array_length(page)>50 THEN page->49->>'id' END);
END $$;

-- The stored inputs of a pending invitation, for a retry under its own key.
CREATE FUNCTION operator_read_customer_invitation(invitation_id bigint)
RETURNS TABLE (operation_key text, name text, slug text, email text, given_name text, family_name text, state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT c.operation_key,c.name,c.slug,c.email,c.given_name,c.family_name,c.state
    FROM public.customer_invitations c WHERE c.id=$1;
$$;

-- Revokes an unjoined invitation: the slug is free, the contact data erased, the
-- invited account no longer admitted. Returns missing, joined (refused: archive
-- the organization instead) or revoked with the key for the provider removal.
CREATE FUNCTION operator_revoke_customer_invitation(invitation_id bigint, correlation text,
    actor_issuer text, actor_subject text)
RETURNS TABLE (status text, operation_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'missing'::text,NULL::text; RETURN; END IF;
    IF inv.state IN ('joined','started') THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'rejected','revoke after join',$3,$4,$2);
        RETURN QUERY SELECT 'joined'::text,NULL::text;
        RETURN;
    END IF;
    IF inv.state<>'revoked' THEN
        UPDATE public.customer_invitations SET state='revoked',email=NULL,given_name=NULL,family_name=NULL,
            provider_cleanup=true WHERE id=inv.id;
        INSERT INTO public.customer_invitation_events(invitation,action,staff_issuer,staff_subject,request_id)
            VALUES (inv.id,'revoked',$3,$4,$2);
    END IF;
    RETURN QUERY SELECT 'revoked'::text,inv.operation_key;
END $$;

-- The identity plugin confirmed the removal of the provider organization. The
-- cleanup stays pending while an invitation call may still be in flight (it
-- could create the organization again); a call older than two minutes has
-- ended. Returns whether a cleanup is still pending.
CREATE FUNCTION operator_customer_invitation_removed(invitation_id bigint, removed_external text,
    correlation text, actor_issuer text, actor_subject text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.id=$1 AND c.state='revoked' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO public.customer_invitation_events(invitation,action,detail,staff_issuer,staff_subject,request_id)
        VALUES (inv.id,'removed',$2,$4,$5,$3);
    IF inv.inviting_since IS NULL OR inv.inviting_since<clock_timestamp()-interval '2 minutes' THEN
        UPDATE public.customer_invitations SET provider_cleanup=false,inviting_since=NULL WHERE id=inv.id;
        RETURN false;
    END IF;
    RETURN true;
END $$;

-- Raw account invitation and removal: `requested` before the provider call,
-- then `applied` or `failed` under the same request ID.
CREATE FUNCTION operator_audit_identity_account(correlation text, instance_name text, canonical_issuer text,
    actor_issuer text, actor_subject text, account_operation text, key text, result text, external text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    INSERT INTO public.identity_account_audit(request_id,provider_instance,issuer,staff_issuer,staff_subject,
        operation,provisioning_key,outcome,external_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (request_id) DO UPDATE SET outcome=EXCLUDED.outcome,external_id=EXCLUDED.external_id,
        finished_at=clock_timestamp()
        WHERE identity_account_audit.outcome='requested' AND EXCLUDED.outcome<>'requested';
$$;

-- Account admission beyond the home organization: a provider organization the
-- Core binds (linked, organization not archived) or that holds an open
-- invitation. After the join only the link counts, so a detach or an archive
-- ends the admission.
CREATE FUNCTION account_organization_admitted(canonical_issuer text, external text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.identity_organization_links l
            JOIN public.cloud_organizations o ON o.id=l.organization
            WHERE l.issuer IN (rtrim($1,'/'),rtrim($1,'/')||'/') AND l.external_id=$2
              AND l.state='linked' AND o.archived_at IS NULL)
        OR EXISTS (SELECT 1 FROM public.customer_invitations c
            WHERE c.issuer IN (rtrim($1,'/'),rtrim($1,'/')||'/') AND c.external_id=$2
              AND c.state='invited' AND c.expires_at>clock_timestamp());
$$;

-- The verified account's principal, if it has one.
CREATE FUNCTION customer_principal() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.principal FROM public.identities i
    WHERE i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true);
$$;

-- Customer side, under spitzli_api with the verified identity bound.
CREATE FUNCTION customer_invitation()
RETURNS TABLE (invitation_name text, invitation_slug text, invitation_state text, org bigint,
    project_id bigint, provisioning text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT c.name,c.slug,c.state,c.organization,r.project,
        CASE WHEN c.state='started' THEN public.onboarding_saas_state(c.organization) END
    FROM public.customer_invitations c
    LEFT JOIN public.organization_onboardings r ON r.organization=c.organization
    LEFT JOIN public.cloud_organizations o ON o.id=c.organization
    WHERE rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/') AND c.subject=current_setting('cloud.subject',true)
      AND (c.state IN ('joined','started') OR (c.state='invited' AND c.expires_at>clock_timestamp()))
      AND o.archived_at IS NULL;
$$;

-- First sign-in: the invited account becomes owner of a new Core organization
-- bound to its provider organization. After that, a join only reports the state
-- and never onboards again. Status: 1 joined, 2 already joined, -1 slug taken,
-- 0 the account already onboarded another organization, -2 its organization
-- chain is broken, -3 the token's organization or email differs from the
-- invitation or the provider organization is linked elsewhere. No row when the
-- verified identity holds no open invitation. Refusals are recorded as events.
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
        WHERE rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/') AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('invited','joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    IF inv.state<>'invited' THEN
        RETURN QUERY SELECT 2,inv.organization;
        RETURN;
    END IF;
    IF inv.expires_at<=clock_timestamp() THEN
        PERFORM public.expire_customer_invitations();
        RETURN;
    END IF;
    reason := CASE
        WHEN $6 IS DISTINCT FROM inv.external_id THEN 'token organization differs from the invitation'
        WHEN lower($5) IS DISTINCT FROM inv.email THEN 'token email differs from the invitation'
        WHEN EXISTS (SELECT 1 FROM public.identity_organization_links l
            WHERE l.issuer=inv.issuer AND l.external_id=inv.external_id) THEN 'provider organization linked elsewhere'
    END;
    IF reason IS NULL THEN
        PERFORM set_config('cloud.customer_invitation',inv.id::text,true);
        SELECT o.status,o.organization_id INTO outcome,org_id FROM public.onboard_organization($1,$2,$3,$4,
            'customer-invitation-'||inv.operation_key,sha256(convert_to(inv.operation_key,'UTF8')),
            inv.name,inv.slug,inv.name,left(inv.name,80),$5,$7) o;
        PERFORM set_config('cloud.customer_invitation','',true);
        IF outcome IS NULL THEN RETURN; END IF;
        reason := CASE outcome WHEN -1 THEN 'slug taken' WHEN 0 THEN 'account onboarded another organization'
            WHEN -2 THEN 'onboarding chain broken' END;
        IF reason IS NULL THEN outcome := 1; END IF;
    END IF;
    IF reason IS NOT NULL THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,principal,request_id)
            VALUES (inv.id,'rejected',reason,public.customer_principal(),$7);
        RETURN QUERY SELECT CASE WHEN outcome IN (-2,-1,0) THEN outcome ELSE -3 END,NULL::bigint;
        RETURN;
    END IF;
    UPDATE public.customer_invitations SET state='joined',organization=org_id WHERE id=inv.id;
    INSERT INTO public.identity_organization_links(organization,provider_instance,issuer,revision,
        provisioning_key,provisioning_name,external_id,external_name,state,request_id)
        VALUES (org_id,inv.provider_instance,inv.issuer,1,'organization-invite-customer-'||inv.operation_key,
            inv.name||' · '||inv.slug,inv.external_id,inv.name,'linked',$7);
    -- The link is the invited account's own act; staff columns name that account.
    INSERT INTO public.identity_organization_link_audit(request_id,organization,provider_instance,issuer,
        staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
        VALUES ($7,org_id,inv.provider_instance,inv.issuer,current_setting('cloud.issuer',true),inv.subject,
            'link','applied',inv.external_id,clock_timestamp());
    INSERT INTO public.customer_invitation_events(invitation,action,principal,request_id)
        VALUES (inv.id,'joined',public.customer_principal(),$7);
    RETURN QUERY SELECT outcome,org_id;
END $$;

-- Start: one SaaS setup per invitation, by the invited account while it owns or
-- administers the organization. 1 started, 2 replay, -2 the chain is broken,
-- -6 no SaaS plan is active, -7 the invited slug is unavailable, -8 the SaaS
-- instance is being deleted (nothing ordered, the invitation stays joined).
-- A usable instance of the SaaS offering (not deleting or deleted) is the setup.
CREATE FUNCTION start_customer_setup(correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    caller bigint := public.customer_principal();
    receipt public.organization_onboardings%ROWTYPE;
    ordered integer;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/') AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT r.* INTO receipt FROM public.organization_onboardings r
        JOIN public.cloud_organizations o ON o.id=r.organization
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
        JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
        JOIN public.organization_memberships m ON m.organization=o.id AND m.principal=caller
        WHERE r.organization=inv.organization AND r.principal=caller AND o.archived_at IS NULL
          AND m.role IN ('owner','admin')
        FOR UPDATE OF o;
    IF NOT FOUND THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,principal,request_id)
            VALUES (inv.id,'rejected','start: onboarding chain broken',caller,$1);
        RETURN -2;
    END IF;
    IF inv.state='started' THEN RETURN 2; END IF;
    IF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND f.saas_mode AND x.state NOT IN ('deleting','deleted'))
       OR EXISTS (SELECT 1 FROM public.saas_installations s WHERE s.organization=inv.organization) THEN
        ordered := 1;
    ELSIF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND f.saas_mode AND x.state='deleting') THEN
        ordered := -8;
    ELSE
        PERFORM set_config('cloud.customer_invitation',inv.id::text,true);
        ordered := public.provision_saas_onboarding(receipt.organization,receipt.project,caller,$1,inv.slug);
        PERFORM set_config('cloud.customer_invitation','',true);
        ordered := CASE ordered WHEN 0 THEN -6 WHEN -1 THEN -7 ELSE ordered END;
    END IF;
    IF ordered<0 THEN
        INSERT INTO public.customer_invitation_events(invitation,action,detail,principal,request_id)
            VALUES (inv.id,'rejected',CASE ordered WHEN -6 THEN 'start: no active SaaS plan'
                WHEN -7 THEN 'start: invited slug unavailable' ELSE 'start: instance deletion in progress' END,caller,$1);
        RETURN ordered;
    END IF;
    UPDATE public.customer_invitations SET state='started' WHERE id=inv.id;
    INSERT INTO public.customer_invitation_events(invitation,action,principal,request_id)
        VALUES (inv.id,'started',caller,$1);
    RETURN 1;
END $$;

REVOKE ALL ON FUNCTION customer_invitation_in_progress(bigint), lock_slug(text), customer_slug_held(text),
    expire_customer_invitations(text), provision_saas_onboarding(bigint,bigint,bigint,text,text),
    operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text,text), operator_list_customer_invitations(bigint),
    operator_read_customer_invitation(bigint), operator_revoke_customer_invitation(bigint,text,text,text),
    operator_customer_invitation_removed(bigint,text,text,text,text),
    operator_audit_identity_account(text,text,text,text,text,text,text,text,text),
    account_organization_admitted(text,text), customer_principal(),
    customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text,text),
    start_customer_setup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text,text),
    start_customer_setup(text), account_organization_admitted(text,text) TO spitzli_api;
