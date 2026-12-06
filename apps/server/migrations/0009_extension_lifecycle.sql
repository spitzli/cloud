CREATE TABLE extension_revisions (
    action text NOT NULL REFERENCES read_extensions,
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (action, manifest_sha256)
);

INSERT INTO extension_revisions SELECT action, manifest_sha256 FROM read_extensions;

CREATE TABLE extension_providers (
    action text NOT NULL REFERENCES read_extensions,
    instance text NOT NULL CHECK (instance ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    endpoint text NOT NULL,
    state text NOT NULL DEFAULT 'disabled' CHECK (state IN ('active', 'draining', 'disabled')),
    PRIMARY KEY (action, instance),
    UNIQUE (action, endpoint)
);

INSERT INTO extension_providers (action, instance, endpoint, state)
SELECT action, 'default', provider_endpoint,
    CASE WHEN provider_enabled THEN 'active' ELSE 'disabled' END FROM read_extensions;

ALTER TABLE read_extensions DROP COLUMN provider_endpoint, DROP COLUMN provider_enabled, DROP COLUMN manifest_sha256;
ALTER TABLE extension_audit ADD COLUMN provider_instance text, ADD COLUMN manifest_sha256 text;
ALTER TABLE extension_audit DROP CONSTRAINT extension_audit_event_check;
ALTER TABLE extension_audit ADD CONSTRAINT extension_audit_event_check CHECK (event IN (
    'installed', 'provider_added', 'provider_enabled', 'provider_disabled', 'provider_draining',
    'provider_removed', 'revision_approved', 'revision_retired', 'granted', 'revoked'
));

GRANT SELECT ON extension_revisions, extension_providers TO spitzli_api;
