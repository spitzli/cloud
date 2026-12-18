-- Operator edits are serialized with activation by the offering row. Runtime
-- roles have no table writes. Keep the one-SaaS partial unique index (0062).
ALTER TABLE offerings ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version>0);
DROP TRIGGER refuse_saas_mode_change ON offerings;
DROP FUNCTION refuse_saas_mode_change();

-- An offering can be edited before its first activation.
ALTER TABLE offering_events
    DROP CONSTRAINT offering_events_action_check,
    ALTER COLUMN revision DROP NOT NULL,
    ADD FOREIGN KEY (offering) REFERENCES offerings,
    ADD COLUMN changes jsonb,
    ADD CHECK ((action='activate' AND revision IS NOT NULL AND changes IS NULL)
        OR (action='edit' AND changes IS NOT NULL AND jsonb_typeof(changes)='object'));

CREATE OR REPLACE FUNCTION operator_list_offerings() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('id',o.id::text,'slug',o.slug,'name',o.name,
        'version',o.version,'visibility',o.visibility,'saasMode',o.saas_mode,'activeRevision',o.active_revision,
        'revisions',(SELECT coalesce(jsonb_agg(jsonb_build_object('revision',r.revision,'plan',r.plan,
            'spec',r.spec,'approved',r.approved_at IS NOT NULL) ORDER BY r.revision),'[]')
            FROM public.offering_revisions r WHERE r.offering=o.id)) ORDER BY o.id),'[]')
    FROM public.offerings o;
$$;

-- Writers always take the control lock before any offering locks. In
-- particular, a competing switch must not hold its target while waiting.
CREATE OR REPLACE FUNCTION operator_create_offering(offering_slug text, offering_name text, offering_visibility text,
    offering_saas boolean, correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE new_id bigint;
BEGIN
    PERFORM public.operator_require_staff();
    IF $4 THEN PERFORM FROM public.saas_control WHERE singleton FOR UPDATE; END IF;
    IF $4 AND EXISTS (SELECT 1 FROM public.offerings WHERE saas_mode) THEN RETURN NULL; END IF;
    new_id := public.next_cloud_id();
    INSERT INTO public.offerings(id,slug,name,visibility,saas_mode,request_id,created_by_issuer,created_by_subject)
        VALUES (new_id,$1,btrim($2),$3,$4,$5,current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'))
        ON CONFLICT DO NOTHING;
    RETURN CASE WHEN FOUND THEN new_id END;
END $$;

-- Shared by activation and switching into SaaS mode. Caller holds the
-- offering lock. The control lock also fences plan changes and onboarding.
CREATE FUNCTION check_saas_revision(offering_id bigint, offering_revision integer, keyring boolean)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    pin text;
    viewer boolean;
    active_pin text;
BEGIN
    SELECT r.plan,public.offering_spec_has_viewer(r.spec) INTO pin,viewer
        FROM public.offering_revisions r WHERE (r.offering,r.revision)=($1,$2);
    IF viewer THEN RETURN -3; END IF;
    IF $3 IS NOT TRUE THEN RETURN -2; END IF;
    SELECT CASE WHEN c.managed THEN c.active END INTO active_pin
        FROM public.saas_control c WHERE c.singleton;
    IF active_pin IS NULL THEN RETURN -6; END IF;
    IF pin IS DISTINCT FROM active_pin THEN RETURN -1; END IF;
    RETURN 1;
END $$;
REVOKE ALL ON FUNCTION check_saas_revision(bigint,integer,boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION operator_activate_offering_revision(offering_id bigint, offering_revision integer,
    correlation text, keyring boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    saas boolean;
    status integer;
BEGIN
    PERFORM public.operator_require_staff();
    PERFORM FROM public.saas_control WHERE singleton FOR UPDATE;
    SELECT o.saas_mode INTO saas FROM public.offerings o WHERE o.id=$1 FOR NO KEY UPDATE;
    IF saas IS NULL OR NOT EXISTS (SELECT FROM public.offering_revisions r
        WHERE (r.offering,r.revision)=($1,$2)) THEN RETURN 0; END IF;
    IF saas THEN
        status := public.check_saas_revision($1,$2,$4);
        IF status=-6 THEN RETURN -1; END IF; -- preserve activation's plan mismatch result
        IF status<>1 THEN RETURN status; END IF;
    END IF;
    UPDATE public.offering_revisions r SET approved_at=clock_timestamp(),approval_request_id=$3,
        approved_by_issuer=current_setting('cloud.config_staff_issuer'),
        approved_by_subject=current_setting('cloud.config_staff_subject')
        WHERE (r.offering,r.revision)=($1,$2) AND r.approved_at IS NULL;
    UPDATE public.offerings o SET active_revision=$2,version=version+1 WHERE o.id=$1;
    INSERT INTO public.offering_events(offering,revision,action,staff_issuer,staff_subject,request_id)
        VALUES ($1,$2,'activate',current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'),$3);
    RETURN 1;
END $$;

-- Positive result is the new version. 0 unknown, -4 stale, -5 plan still active.
-- Other negative values come from check_saas_revision.
CREATE FUNCTION operator_edit_offering(offering_id bigint, expected_version integer,
    new_name text, new_visibility text, new_saas boolean, keyring boolean, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    prior public.offerings%ROWTYPE;
    edited public.offerings%ROWTYPE;
    status integer;
    delta jsonb;
    previous public.offerings%ROWTYPE;
    plan_active boolean;
BEGIN
    PERFORM public.operator_require_staff();
    IF $5 IS NOT NULL THEN
        SELECT active IS NOT NULL OR NOT managed INTO STRICT plan_active
            FROM public.saas_control WHERE singleton FOR UPDATE;
    END IF;
    SELECT * INTO prior FROM public.offerings WHERE id=$1 FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN 0; END IF;
    IF prior.version IS DISTINCT FROM $2 THEN RETURN -4; END IF;
    IF $5 IS NOT NULL AND $5<>prior.saas_mode THEN
        IF $5 THEN
            -- Pinned instances use their own revision even after activation.
            IF EXISTS (SELECT FROM public.offering_revisions r WHERE r.offering=$1
                AND public.offering_spec_has_viewer(r.spec)) THEN RETURN -3; END IF;
            status := public.check_saas_revision($1,prior.active_revision,$6);
            IF status<>1 THEN RETURN status; END IF;
            -- Only a validated successor permits retiring the current owner
            -- under an active plan. Both writes and audits commit together.
            UPDATE public.offerings SET saas_mode=false,version=version+1
                WHERE saas_mode AND id<>$1 RETURNING * INTO previous;
            IF FOUND THEN
                INSERT INTO public.offering_events(offering,revision,action,staff_issuer,staff_subject,request_id,changes)
                    VALUES (previous.id,previous.active_revision,'edit',current_setting('cloud.config_staff_issuer'),
                        current_setting('cloud.config_staff_subject'),$7,'{"saasMode":{"old":true,"new":false}}');
            END IF;
        ELSIF plan_active THEN
            -- An unmanaged installation may still supply a file plan to
            -- onboarding. Require explicit plan deactivation in that case.
            RETURN -5;
        END IF;
    END IF;
    UPDATE public.offerings SET name=coalesce(btrim($3),name),visibility=coalesce($4,visibility),
        saas_mode=coalesce($5,saas_mode),version=version+1 WHERE id=$1 RETURNING * INTO edited;
    SELECT coalesce(jsonb_object_agg(field,jsonb_build_object('old',was,'new',now_value)),'{}')
        INTO delta FROM (VALUES
            ('name',to_jsonb(prior.name),to_jsonb(edited.name)),
            ('visibility',to_jsonb(prior.visibility),to_jsonb(edited.visibility)),
            ('saasMode',to_jsonb(prior.saas_mode),to_jsonb(edited.saas_mode))
        ) AS fields(field,was,now_value) WHERE was IS DISTINCT FROM now_value;
    INSERT INTO public.offering_events(offering,revision,action,staff_issuer,staff_subject,request_id,changes)
        VALUES ($1,prior.active_revision,'edit',current_setting('cloud.config_staff_issuer'),
            current_setting('cloud.config_staff_subject'),$7,delta);
    RETURN edited.version;
END $$;
REVOKE ALL ON FUNCTION operator_edit_offering(bigint,integer,text,text,boolean,boolean,text) FROM PUBLIC;

-- Record the exact owner on the receipt for both ordinary and invited
-- onboardings. Before 0073 the SaaS offering could never change. An invited
-- setup always orders its reserved slug. Ordinary onboarding shares the
-- organization creation request ID with the initial apply job. An organization
-- created without a plan may have ordered its own instances later.
ALTER TABLE organization_onboardings ADD COLUMN setup_instance bigint REFERENCES instances;
UPDATE organization_onboardings r SET setup_instance=(
    SELECT x.id FROM instances x JOIN offerings f ON f.id=x.offering
    LEFT JOIN customer_invitations c ON c.organization=r.organization
    WHERE x.organization=r.organization AND f.saas_mode AND
        ((c.state='started' AND x.slug=c.slug) OR
         (c.id IS NULL AND x.project=r.project AND EXISTS (
             SELECT FROM instance_jobs j JOIN organization_audit a ON a.request_id=j.request_id
             WHERE j.instance=x.id AND j.kind='apply' AND j.generation=1
               AND a.organization=r.organization AND a.action='organization.created'))))
WHERE NOT EXISTS (SELECT FROM saas_installations s WHERE s.organization=r.organization);

CREATE OR REPLACE FUNCTION provision_saas_onboarding(org bigint, project_id bigint, requester bigint, correlation text,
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
        UPDATE public.organization_onboardings SET setup_instance=NULL WHERE organization=$1;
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
    UPDATE public.organization_onboardings SET setup_instance=new_id WHERE organization=$1;
    PERFORM public.enqueue_instance_job(new_id,'apply',1,$3,$4);
    RETURN 1;
END $$;

-- The onboarding receipt reports whichever owner provisions the organization.
CREATE OR REPLACE FUNCTION onboarding_saas_state(org bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(s.state,(SELECT x.state FROM public.instances x
        WHERE x.organization=r.organization AND x.id=r.setup_instance))
    FROM public.organization_onboardings r
    JOIN public.identities i ON i.principal=r.principal
    JOIN public.cloud_organizations o ON o.id=r.organization
    LEFT JOIN public.saas_installations s ON s.organization=r.organization
    WHERE r.organization=org AND o.archived_at IS NULL
      AND i.issuer=current_setting('cloud.issuer',true)
      AND i.subject=current_setting('cloud.subject',true)
$$;

CREATE OR REPLACE FUNCTION start_customer_setup(correlation text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    inv public.customer_invitations%ROWTYPE;
    caller bigint := public.customer_principal();
    caller_role text;
    receipt public.organization_onboardings%ROWTYPE;
    chained boolean;
    ordered integer;
    owner_id bigint;
    owner_state text;
BEGIN
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.issuer=current_setting('cloud.issuer',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started');
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Archive locks the organization before erasing the invitation contact.
    -- Follow that order and recheck both membership and invitation after waiting.
    caller_role := public.lock_cloud_organization(inv.organization);
    SELECT c.* INTO inv FROM public.customer_invitations c
        WHERE c.id=inv.id AND c.organization=inv.organization
          AND c.issuer=current_setting('cloud.issuer',true)
          AND c.subject=current_setting('cloud.subject',true)
          AND c.state IN ('joined','started') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT r.* INTO receipt FROM public.organization_onboardings r
        JOIN public.workspace_ownership w ON w.workspace=r.workspace AND w.organization=r.organization
        JOIN public.projects p ON p.id=r.project AND p.organization=w.workspace
        WHERE r.organization=inv.organization AND r.principal=caller;
    chained := FOUND;
    IF NOT chained OR caller_role IS NULL OR caller_role NOT IN ('owner','admin') THEN
        PERFORM public.customer_event(inv.id,NULL,'rejected','start_onboarding_chain_broken','account',NULL,NULL,caller,$1);
        RETURN -2;
    END IF;
    -- Hold the same snapshot of the mode for the replay check and the order.
    PERFORM FROM public.saas_control WHERE singleton FOR SHARE;
    SELECT x.id,x.state INTO owner_id,owner_state
        FROM public.instances x JOIN public.offerings f ON f.id=x.offering
        WHERE x.organization=inv.organization AND x.state<>'deleted'
          AND (x.id=receipt.setup_instance OR (f.saas_mode AND x.slug=inv.slug))
        ORDER BY (x.id=receipt.setup_instance) DESC LIMIT 1 FOR SHARE OF x;
    IF EXISTS (SELECT FROM public.saas_installations s WHERE s.organization=inv.organization) THEN
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
    ELSIF owner_state='deleting' THEN
        ordered := -8;
    ELSIF owner_id IS NOT NULL THEN
        IF owner_id IS DISTINCT FROM receipt.setup_instance THEN
            UPDATE public.organization_onboardings SET setup_instance=owner_id WHERE organization=inv.organization;
        END IF;
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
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
