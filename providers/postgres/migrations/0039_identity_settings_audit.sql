CREATE TABLE identity_settings_audit (
    request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    provider text NOT NULL,
    scope text NOT NULL,
    setting text NOT NULL,
    staff_issuer text NOT NULL,
    staff_subject text NOT NULL,
    previous_revision text NOT NULL CHECK (previous_revision ~ '^[0-9a-f]{64}$'),
    requested jsonb NOT NULL,
    result_revision text CHECK (result_revision ~ '^[0-9a-f]{64}$'),
    outcome text NOT NULL CHECK (outcome IN ('pending','applied','rejected','unknown')),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz
);

CREATE UNIQUE INDEX identity_settings_pending
    ON identity_settings_audit (provider,scope,setting) WHERE outcome='pending';

CREATE FUNCTION begin_identity_settings_change(
    correlation text, origin text, target_scope text, target_setting text,
    staff_issuer text, staff_subject text, revision text, intent jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended($2 || '|' || $3 || '|' || $4, 3940505271));
    -- A crashed worker can leave a pending marker. A subsequent write still
    -- has to present the current provider revision before making its change.
    UPDATE public.identity_settings_audit
    SET outcome='unknown',finished_at=clock_timestamp()
    WHERE provider=$2 AND scope=$3 AND setting=$4 AND outcome='pending'
      AND started_at < clock_timestamp()-interval '2 minutes';
    INSERT INTO public.identity_settings_audit
        (request_id,provider,scope,setting,staff_issuer,staff_subject,previous_revision,requested,outcome)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending')
        ON CONFLICT (provider,scope,setting) WHERE outcome='pending' DO NOTHING;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION finish_identity_settings_change(correlation text, result text, revision text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF $2 NOT IN ('applied','rejected','unknown') THEN
        RAISE EXCEPTION 'Invalid identity settings outcome';
    END IF;
    UPDATE public.identity_settings_audit
    SET outcome=$2,result_revision=$3,finished_at=clock_timestamp()
    WHERE request_id=$1 AND outcome='pending';
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION begin_identity_settings_change(text,text,text,text,text,text,text,jsonb),
    finish_identity_settings_change(text,text,text) FROM PUBLIC;
