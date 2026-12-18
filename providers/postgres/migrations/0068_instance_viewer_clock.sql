-- Viewer grants and sessions took created_at and expires_at from two
-- clock_timestamp() calls, so expires_at could exceed created_at plus the
-- 8-hour or 1-hour bound by microseconds and fail its CHECK (a sporadic
-- 503). Both now use one timestamp. Privileges are kept by CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION operator_grant_instance_viewer(instance_id bigint, grant_reason text, correlation text, fresh_mfa boolean)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    issuer text := nullif(current_setting('cloud.config_staff_issuer',true),'');
    subject text := nullif(current_setting('cloud.config_staff_subject',true),'');
    access boolean;
    chosen bigint;
    granted_at timestamptz;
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
    granted_at := clock_timestamp();
    INSERT INTO public.instance_viewer_grants(instance,staff_issuer,staff_subject,reason,request_id,created_at,expires_at)
        VALUES ($1,issuer,subject,btrim($2),$3,granted_at,granted_at+interval '8 hours')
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

CREATE OR REPLACE FUNCTION redeem_instance_viewer_ticket(ticket bytea, view_origin text, session bytea)
RETURNS TABLE (instance bigint, grant_id bigint, principal bigint, project bigint, staff_issuer text,
    staff_subject text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
#variable_conflict use_column
DECLARE
    chosen bigint;
    bound_origin text;
    opened_at timestamptz;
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
    opened_at := clock_timestamp();
    INSERT INTO public.instance_viewer_sessions(token_hash,grant_id,origin,created_at,expires_at)
        VALUES ($3,chosen,$2,opened_at,least(opened_at+interval '1 hour',coalesce(g.expires_at,'infinity')));
    RETURN QUERY SELECT s.instance,s.grant_id,s.principal,s.project,s.staff_issuer,s.staff_subject,s.expires_at
        FROM public.admit_instance_viewer_session($3,$2) s;
END $$;
