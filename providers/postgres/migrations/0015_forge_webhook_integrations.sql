ALTER TABLE app_builds DROP CONSTRAINT app_build_github_origin;
DROP INDEX app_build_github_delivery;
DROP INDEX app_build_github_commit;
ALTER TABLE app_builds RENAME COLUMN github_delivery TO webhook_delivery;
ALTER TABLE app_builds RENAME COLUMN github_payload_sha256 TO webhook_payload_sha256;

ALTER TABLE app_builds ADD COLUMN webhook_integration text;
UPDATE app_builds SET webhook_integration = 'github' WHERE webhook_delivery IS NOT NULL;
ALTER TABLE app_builds ADD CONSTRAINT app_build_webhook_origin CHECK (
    (webhook_integration IS NULL AND webhook_delivery IS NULL AND webhook_payload_sha256 IS NULL)
    OR (webhook_integration IS NOT NULL AND webhook_delivery IS NOT NULL AND webhook_payload_sha256 IS NOT NULL
        AND webhook_integration ~ '^[a-z][a-z0-9_-]{0,47}$'
        AND webhook_delivery ~ '^[A-Za-z0-9_:-]{1,96}$'
        AND webhook_payload_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX app_build_webhook_delivery ON app_builds(project,app,webhook_integration,webhook_delivery)
    WHERE webhook_integration IS NOT NULL;
CREATE UNIQUE INDEX app_build_webhook_commit ON app_builds(project,app,webhook_integration,commit_hash)
    WHERE webhook_integration IS NOT NULL;
