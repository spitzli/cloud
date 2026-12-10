-- An owner provisions exact project grants for approved event consumer releases.
-- Regranting creates a new subscription ID and never revives older deliveries.
CREATE TABLE plugin_event_subscriptions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    project bigint NOT NULL CHECK (project > 0),
    installation text NOT NULL CHECK (installation ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
    plugin_id text NOT NULL CHECK (plugin_id ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
    version text NOT NULL CHECK (octet_length(version) BETWEEN 1 AND 64),
    manifest_sha256 bytea NOT NULL CHECK (octet_length(manifest_sha256) = 32),
    granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz
);
CREATE UNIQUE INDEX plugin_event_subscription_active
    ON plugin_event_subscriptions (project, installation) WHERE revoked_at IS NULL;

CREATE TABLE plugin_event_deliveries (
    subscription bigint NOT NULL REFERENCES plugin_event_subscriptions(id),
    operation bigint NOT NULL CHECK (operation > 0),
    app bigint NOT NULL CHECK (app > 0),
    occurred_at bigint NOT NULL,
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt BETWEEN 0 AND 8),
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'acknowledged', 'rejected', 'exhausted', 'revoked')),
    completed_at timestamptz,
    PRIMARY KEY (subscription, operation),
    CHECK ((state = 'pending') = (completed_at IS NULL))
);
CREATE INDEX plugin_event_deliveries_due
    ON plugin_event_deliveries (subscription, available_at, operation) WHERE state = 'pending';

ALTER TABLE plugin_event_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_event_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY plugin_event_subscription_read ON plugin_event_subscriptions FOR SELECT
    USING (pg_has_role(current_user, to_regrole('spitzli_event_dispatcher'), 'USAGE'));
CREATE POLICY plugin_event_delivery_read ON plugin_event_deliveries FOR SELECT
    USING (pg_has_role(current_user, to_regrole('spitzli_event_dispatcher'), 'USAGE'));
CREATE POLICY plugin_event_delivery_update ON plugin_event_deliveries FOR UPDATE
    USING (pg_has_role(current_user, to_regrole('spitzli_event_dispatcher'), 'USAGE') AND state = 'pending')
    WITH CHECK (pg_has_role(current_user, to_regrole('spitzli_event_dispatcher'), 'USAGE'));

CREATE FUNCTION capture_plugin_event_deliveries() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    INSERT INTO public.plugin_event_deliveries (subscription, operation, app, occurred_at)
    SELECT s.id, NEW.operation, NEW.app, floor(extract(epoch from NEW.created_at))::bigint
    FROM public.plugin_event_subscriptions s
    WHERE s.project = NEW.project AND s.revoked_at IS NULL
    FOR SHARE OF s
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION capture_plugin_event_deliveries() FROM PUBLIC;

CREATE TRIGGER capture_plugin_event_deliveries AFTER INSERT ON plugin_event_outbox
    FOR EACH ROW EXECUTE FUNCTION capture_plugin_event_deliveries();

CREATE FUNCTION revoke_plugin_event_deliveries() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    UPDATE public.plugin_event_deliveries
    SET state = 'revoked', completed_at = clock_timestamp()
    WHERE subscription = NEW.id AND state = 'pending';
    RETURN NEW;
END
$$;
CREATE TRIGGER revoke_plugin_event_deliveries AFTER UPDATE OF revoked_at ON plugin_event_subscriptions
    FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION revoke_plugin_event_deliveries();
