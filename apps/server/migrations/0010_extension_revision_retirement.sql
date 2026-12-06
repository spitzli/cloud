ALTER TABLE extension_revisions ADD COLUMN approved boolean NOT NULL DEFAULT true;

ALTER TABLE extension_audit DROP CONSTRAINT extension_audit_event_check;
ALTER TABLE extension_audit ADD CONSTRAINT extension_audit_event_check CHECK (event IN (
    'installed', 'provider_added', 'provider_enabled', 'provider_disabled', 'provider_draining',
    'provider_removed', 'revision_approved', 'revision_retired', 'revision_restored', 'granted', 'revoked'
));
