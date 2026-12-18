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
        FROM public.saas_control c WHERE c.singleton FOR UPDATE;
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

-- Positive result is the new version. 0 unknown, -4 stale, -5 already
-- assigned. Other negative values come from check_saas_revision.
CREATE FUNCTION operator_edit_offering(offering_id bigint, expected_version integer,
    new_name text, new_visibility text, new_saas boolean, keyring boolean, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    prior public.offerings%ROWTYPE;
    edited public.offerings%ROWTYPE;
    status integer;
    delta jsonb;
BEGIN
    PERFORM public.operator_require_staff();
    SELECT * INTO prior FROM public.offerings WHERE id=$1 FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN 0; END IF;
    IF prior.version IS DISTINCT FROM $2 THEN RETURN -4; END IF;
    IF $5 IS NOT NULL AND $5<>prior.saas_mode THEN
        IF $5 THEN
            status := public.check_saas_revision($1,prior.active_revision,$6);
            IF status<>1 THEN RETURN status; END IF;
        ELSE
            PERFORM FROM public.saas_control WHERE singleton FOR UPDATE;
        END IF;
    END IF;
    BEGIN
        UPDATE public.offerings SET name=coalesce(btrim($3),name),visibility=coalesce($4,visibility),
            saas_mode=coalesce($5,saas_mode),version=version+1 WHERE id=$1 RETURNING * INTO edited;
    EXCEPTION WHEN unique_violation THEN
        -- Only saas_mode is a mutable unique key. This also covers racing creates.
        RETURN -5;
    END;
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

-- A replay must recognize the setup even after its offering leaves SaaS
-- mode. Remember the offering that satisfied the start, including pre-upgrade
-- starts. Do not change any instance or claim unrelated future instances.
ALTER TABLE customer_invitations ADD COLUMN setup_offering bigint REFERENCES offerings;
UPDATE customer_invitations c SET setup_offering=f.id FROM offerings f
    WHERE c.state='started' AND f.saas_mode AND EXISTS (SELECT FROM instances x
        WHERE x.organization=c.organization AND x.offering=f.id AND x.state<>'deleted');

CREATE OR REPLACE FUNCTION start_customer_setup(correlation text) RETURNS integer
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
    IF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND (f.saas_mode OR f.id=inv.setup_offering) AND x.state NOT IN ('deleting','deleted'))
       OR EXISTS (SELECT 1 FROM public.saas_installations s WHERE s.organization=inv.organization) THEN
        ordered := CASE inv.state WHEN 'started' THEN 2 ELSE 1 END;
    ELSIF EXISTS (SELECT 1 FROM public.instances x JOIN public.offerings f ON f.id=x.offering
            WHERE x.organization=inv.organization AND (f.saas_mode OR f.id=inv.setup_offering) AND x.state='deleting') THEN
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
        UPDATE public.customer_invitations SET state='started',setup_offering=(
            SELECT f.id FROM public.offerings f WHERE f.saas_mode AND EXISTS (
                SELECT FROM public.instances x WHERE x.organization=inv.organization
                    AND x.offering=f.id AND x.state NOT IN ('deleting','deleted')))
            WHERE id=inv.id;
        PERFORM public.customer_event(inv.id,NULL,'started',NULL,'account',NULL,NULL,caller,$1);
    END IF;
    RETURN ordered;
END $$;
