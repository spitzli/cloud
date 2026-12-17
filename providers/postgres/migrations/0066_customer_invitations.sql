-- Operator invitations of customer companies (Pachtify360 target note, rule 9).
-- Staff invite a company: the identity plugin creates its provider organization
-- and first account (invitation key reused as provisioning key). That account's
-- first sign-in runs onboard_organization with it as owner and binds the Core
-- organization to the provider organization. The SaaS instance is ordered only
-- when the customer starts the setup. The verified token's issuer and subject
-- (cloud.issuer, cloud.subject) select the invitation, never a request body.
-- `issuer` is the identity plugin's normalized issuer (trailing slash), as in
-- identity_organization_links; account tokens compare without that slash.
CREATE TABLE customer_invitations (
    id bigint PRIMARY KEY CHECK (id>0),
    operation_key text NOT NULL UNIQUE CHECK (operation_key ~ '^[0-9a-f]{32}$'),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    -- Organization and instance slug; stays taken like instance slugs.
    slug text NOT NULL UNIQUE,
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    given_name text NOT NULL CHECK (char_length(btrim(given_name)) BETWEEN 1 AND 100),
    family_name text NOT NULL CHECK (char_length(btrim(family_name)) BETWEEN 1 AND 100),
    provider_instance text NOT NULL CHECK (provider_instance ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 2048),
    external_id text CHECK (octet_length(external_id) BETWEEN 1 AND 256),
    subject text CHECK (octet_length(subject) BETWEEN 1 AND 256),
    -- pending: provider outcome unconfirmed; invited: awaiting first sign-in;
    -- joined: Core organization exists; started: SaaS setup ordered.
    state text NOT NULL CHECK (state IN ('pending','invited','joined','started')),
    organization bigint UNIQUE REFERENCES cloud_organizations,
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (issuer,external_id),
    UNIQUE (issuer,subject),
    CHECK ((state='pending') = (external_id IS NULL)),
    CHECK ((external_id IS NULL) = (subject IS NULL)),
    CHECK ((state IN ('joined','started')) = (organization IS NOT NULL))
);

CREATE TABLE customer_invitation_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invitation bigint NOT NULL REFERENCES customer_invitations,
    action text NOT NULL CHECK (action IN ('invite','invited','joined','started')),
    staff_issuer text,
    staff_subject text,
    principal bigint REFERENCES principals,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((staff_subject IS NULL) <> (principal IS NULL))
);
CREATE INDEX customer_invitation_events_invitation ON customer_invitation_events (invitation,id);
ALTER TABLE customer_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_invitation_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON customer_invitations, customer_invitation_events FROM PUBLIC;

-- The SaaS decision of enqueue_saas (0062), unchanged, for one onboarding receipt.
CREATE FUNCTION provision_saas_onboarding(org bigint, project_id bigint, requester bigint, correlation text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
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
    IF pin IS NULL THEN RETURN; END IF;
    SELECT o.id,o.active_revision,r.spec,r.plan INTO chosen,chosen_revision,spec,revision_plan
        FROM public.offerings o JOIN public.offering_revisions r ON (r.offering,r.revision)=(o.id,o.active_revision)
        WHERE o.saas_mode AND r.approved_at IS NOT NULL;
    IF NOT FOUND THEN
        INSERT INTO public.saas_installations(organization,plan,request_id) VALUES ($1,pin,$4);
        INSERT INTO public.saas_audit(organization,attempt,state,request_id) VALUES ($1,0,'queued',$4);
        RETURN;
    END IF;
    IF revision_plan IS DISTINCT FROM pin THEN
        RAISE EXCEPTION 'The SaaS offering pins another plan than the active SaaS plan' USING ERRCODE='object_in_use';
    END IF;
    new_id := public.next_cloud_id();
    SELECT o.slug INTO STRICT candidate FROM public.cloud_organizations o WHERE o.id=$1;
    IF NOT public.instance_slug_allowed(candidate) THEN candidate := 'i'||new_id; END IF;
    INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
        VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
            candidate||'.'||(spec->'target'->>'address_domain'))
        ON CONFLICT (slug) DO NOTHING;
    IF NOT FOUND THEN
        candidate := 'i'||new_id;
        INSERT INTO public.instances(id,organization,project,offering,revision,slug,state,address)
            VALUES (new_id,$1,$2,chosen,chosen_revision,candidate,'provisioning',
                candidate||'.'||(spec->'target'->>'address_domain'));
    END IF;
    PERFORM public.enqueue_instance_job(new_id,'apply',1,$3,$4);
END $$;

-- An invited customer joins first; its SaaS setup follows start_customer_setup.
CREATE OR REPLACE FUNCTION enqueue_saas() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.customer_invitations c
        JOIN public.identities i ON rtrim(i.issuer,'/')=rtrim(c.issuer,'/') AND i.subject=c.subject
        WHERE i.principal=NEW.principal AND c.state='invited') THEN
        PERFORM public.provision_saas_onboarding(NEW.organization,NEW.project,NEW.principal,
            current_setting('cloud.saas_request',true));
    END IF;
    RETURN NEW;
END $$;

-- Operator side: staff are passed explicitly like operator_archive_onboarded_organization.
-- Returns pending (call the provider), invited/joined/started (replay), slug or conflict.
CREATE FUNCTION operator_begin_customer_invitation(key text, invitation_name text, invitation_slug text,
    invitation_email text, given text, family text, instance_name text, canonical_issuer text,
    correlation text, actor_issuer text, actor_subject text)
RETURNS TABLE (status text, invitation_id bigint, external_id text, subject text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    new_id bigint;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN
        IF NOT public.instance_slug_allowed($3)
           OR EXISTS (SELECT 1 FROM public.cloud_organizations o WHERE o.slug=$3)
           OR EXISTS (SELECT 1 FROM public.instances x WHERE x.slug=$3) THEN
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
        new_id := public.next_cloud_id();
        INSERT INTO public.customer_invitations(id,operation_key,name,slug,email,given_name,family_name,
            provider_instance,issuer,state,staff_issuer,staff_subject,request_id)
            VALUES (new_id,$1,$2,$3,$4,$5,$6,$7,$8,'pending',$10,$11,$9)
            ON CONFLICT DO NOTHING;
        IF FOUND THEN
            INSERT INTO public.customer_invitation_events(invitation,action,staff_issuer,staff_subject,request_id)
                VALUES (new_id,'invite',$10,$11,$9);
            RETURN QUERY SELECT 'pending'::text,new_id,NULL::text,NULL::text;
            RETURN;
        END IF;
        -- The same key committed meanwhile, or another invitation holds the slug.
        SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
        IF NOT FOUND THEN
            RETURN QUERY SELECT 'slug'::text,NULL::bigint,NULL::text,NULL::text;
            RETURN;
        END IF;
    END IF;
    IF (inv.name,inv.slug,inv.email,inv.given_name,inv.family_name,inv.provider_instance,inv.issuer)
        IS DISTINCT FROM ($2,$3,$4,$5,$6,$7,$8) THEN
        RETURN QUERY SELECT 'conflict'::text,NULL::bigint,NULL::text,NULL::text;
        RETURN;
    END IF;
    RETURN QUERY SELECT inv.state,inv.id,inv.external_id,inv.subject;
END $$;

-- Records the provider organization and account; repeats with the same result are replays.
CREATE FUNCTION operator_finish_customer_invitation(key text, resolved_external text, resolved_subject text,
    correlation text, actor_issuer text, actor_subject text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE inv public.customer_invitations%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c WHERE c.operation_key=$1 FOR UPDATE;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF inv.state<>'pending' THEN
        RETURN CASE WHEN (inv.external_id,inv.subject)=($2,$3) THEN inv.state ELSE 'conflict' END;
    END IF;
    -- A provider organization or account bound elsewhere is never taken over.
    IF EXISTS (SELECT 1 FROM public.identity_organization_links l WHERE l.issuer=inv.issuer AND l.external_id=$2)
       OR EXISTS (SELECT 1 FROM public.customer_invitations c
           WHERE c.issuer=inv.issuer AND (c.external_id=$2 OR c.subject=$3))
       OR EXISTS (SELECT 1 FROM public.identities i JOIN public.organization_onboardings r ON r.principal=i.principal
           WHERE rtrim(i.issuer,'/')=rtrim(inv.issuer,'/') AND i.subject=$3) THEN
        RETURN 'conflict';
    END IF;
    UPDATE public.customer_invitations SET state='invited',external_id=$2,subject=$3 WHERE id=inv.id;
    INSERT INTO public.customer_invitation_events(invitation,action,staff_issuer,staff_subject,request_id)
        VALUES (inv.id,'invited',$5,$6,$4);
    RETURN 'invited';
END $$;

CREATE FUNCTION operator_list_customer_invitations() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id::text,'name',c.name,'slug',c.slug,'email',c.email,
        'state',c.state,'organization',c.organization::text,'externalOrganization',c.external_id,
        'staffSubject',c.staff_subject,'createdAt',extract(epoch FROM c.created_at)::bigint) ORDER BY c.id DESC),'[]')
    FROM (SELECT * FROM public.customer_invitations ORDER BY id DESC LIMIT 100) c;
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
      AND c.state<>'pending' AND o.archived_at IS NULL;
$$;

-- First sign-in: the invited account becomes owner of a new Core organization
-- bound to its provider organization. Status as onboard_organization; no row
-- when the verified identity holds no invitation.
CREATE FUNCTION join_customer_invitation(candidate_principal bigint, candidate_org bigint,
    candidate_workspace bigint, candidate_project bigint, owner_email text, correlation text)
RETURNS TABLE (status integer, organization_id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    outcome integer;
    org_id bigint;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/') AND c.subject=current_setting('cloud.subject',true)
          AND c.state<>'pending' FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT o.status,o.organization_id INTO outcome,org_id FROM public.onboard_organization($1,$2,$3,$4,
        'customer-invitation-'||inv.operation_key,sha256(convert_to(inv.operation_key,'UTF8')),
        inv.name,inv.slug,inv.name,left(inv.name,80),$5,$6) o;
    IF outcome IS NULL THEN RETURN; END IF;
    IF outcome=1 THEN
        UPDATE public.customer_invitations SET state='joined',organization=org_id WHERE id=inv.id;
        INSERT INTO public.identity_organization_links(organization,provider_instance,issuer,revision,
            provisioning_key,provisioning_name,external_id,external_name,state,request_id)
            VALUES (org_id,inv.provider_instance,inv.issuer,1,inv.operation_key,inv.name,
                inv.external_id,inv.name,'linked',$6);
        INSERT INTO public.identity_organization_link_audit(request_id,organization,provider_instance,issuer,
            staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
            VALUES ($6,org_id,inv.provider_instance,inv.issuer,inv.staff_issuer,inv.staff_subject,
                'link','applied',inv.external_id,clock_timestamp());
        INSERT INTO public.customer_invitation_events(invitation,action,principal,request_id)
            VALUES (inv.id,'joined',current_setting('cloud.principal')::bigint,$6);
    END IF;
    RETURN QUERY SELECT outcome,org_id;
END $$;

-- Start: one SaaS setup per invitation, by the invited account while it owns or
-- administers the organization. 1 started, 2 replay, -2 the chain is broken.
CREATE FUNCTION start_customer_setup(correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    caller bigint;
    receipt public.organization_onboardings%ROWTYPE;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE rtrim(c.issuer,'/')=rtrim(current_setting('cloud.issuer',true),'/') AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT i.principal INTO caller FROM public.identities i
        WHERE i.issuer=current_setting('cloud.issuer',true) AND i.subject=inv.subject;
    SELECT r.* INTO receipt FROM public.organization_onboardings r
        JOIN public.cloud_organizations o ON o.id=r.organization
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=o.id
        JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
        JOIN public.organization_memberships m ON m.organization=o.id AND m.principal=caller
        WHERE r.organization=inv.organization AND r.principal=caller AND o.archived_at IS NULL
          AND m.role IN ('owner','admin')
        FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN -2; END IF;
    IF inv.state='started' THEN RETURN 2; END IF;
    PERFORM public.provision_saas_onboarding(receipt.organization,receipt.project,caller,$1);
    UPDATE public.customer_invitations SET state='started' WHERE id=inv.id;
    INSERT INTO public.customer_invitation_events(invitation,action,principal,request_id)
        VALUES (inv.id,'started',caller,$1);
    RETURN 1;
END $$;

REVOKE ALL ON FUNCTION provision_saas_onboarding(bigint,bigint,bigint,text),
    operator_begin_customer_invitation(text,text,text,text,text,text,text,text,text,text,text),
    operator_finish_customer_invitation(text,text,text,text,text,text), operator_list_customer_invitations(),
    customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text),
    start_customer_setup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_invitation(), join_customer_invitation(bigint,bigint,bigint,bigint,text,text),
    start_customer_setup(text) TO spitzli_api;
