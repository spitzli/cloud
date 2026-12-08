CREATE TABLE app_domains (
    id bigint PRIMARY KEY CHECK (id > 0),
    project bigint NOT NULL,
    app bigint NOT NULL,
    hostname text COLLATE "C" NOT NULL,
    kind text NOT NULL CHECK (kind IN ('managed','custom')),
    challenge text,
    challenge_expires_at timestamptz,
    verified boolean NOT NULL DEFAULT false,
    FOREIGN KEY (project, app) REFERENCES apps (project, id) ON DELETE CASCADE,
    UNIQUE (project, app, hostname),
    CHECK (length(hostname) BETWEEN 3 AND 253 AND hostname = lower(hostname)),
    CHECK (
        (kind = 'managed' AND challenge IS NULL AND challenge_expires_at IS NULL AND verified)
        OR (kind = 'custom' AND challenge IS NOT NULL AND challenge_expires_at IS NOT NULL
            AND challenge ~ '^spitzli-verification=[0-9a-f]{64}$')
    )
);
-- A pending custom challenge cannot reserve a name against another app.
CREATE UNIQUE INDEX app_domains_verified_hostname ON app_domains (hostname) WHERE verified;
CREATE INDEX app_domains_app_id ON app_domains (project, app, id);
CREATE INDEX app_domains_expiry ON app_domains (project, app, challenge_expires_at, id) WHERE NOT verified;

ALTER TABLE app_domains ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_app_domain ON app_domains TO spitzli_api
    USING (project = NULLIF(current_setting('cloud.project', true), '')::bigint)
    WITH CHECK (project = NULLIF(current_setting('cloud.project', true), '')::bigint);
GRANT SELECT, INSERT, DELETE ON app_domains TO spitzli_api;
GRANT UPDATE (verified) ON app_domains TO spitzli_api;

-- A revoked mapping still has an identity in the audit trail.
ALTER TABLE audit ADD COLUMN app_domain bigint;

CREATE FUNCTION release_deleted_app_domains() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    -- This slice allocates names without publishing routes. Once edge routing
    -- exists, defer reuse until its reconciler confirms removal.
    WITH released AS (
        DELETE FROM public.app_domains WHERE project = NEW.project AND app = NEW.id
        RETURNING id
    )
    INSERT INTO public.audit (project, actor, action, operation, app_domain)
    SELECT NEW.project, o.actor, 'apps.domains.released', o.id, released.id
    FROM released
    JOIN public.operations o ON o.project = NEW.project AND o.app = NEW.id
        AND o.generation = NEW.generation AND o.action = 'apps.delete' AND o.state = 3;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION release_deleted_app_domains() FROM PUBLIC;
CREATE TRIGGER release_app_domains_after_deletion
    AFTER UPDATE OF state ON apps
    FOR EACH ROW WHEN (NEW.state = 3 AND OLD.state IS DISTINCT FROM NEW.state)
    EXECUTE FUNCTION release_deleted_app_domains();
