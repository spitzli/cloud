CREATE TABLE read_extensions (
    action text PRIMARY KEY,
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    provider_endpoint text NOT NULL,
    provider_enabled boolean NOT NULL DEFAULT false
);

CREATE TABLE project_action_grants (
    project bigint NOT NULL REFERENCES projects,
    principal bigint NOT NULL REFERENCES principals,
    action text NOT NULL REFERENCES read_extensions,
    PRIMARY KEY (project, principal, action)
);

CREATE TABLE extension_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    database_operator name NOT NULL DEFAULT session_user,
    event text NOT NULL CHECK (event IN ('installed', 'provider_enabled', 'provider_disabled', 'granted', 'revoked')),
    action text NOT NULL REFERENCES read_extensions,
    project bigint REFERENCES projects,
    principal bigint REFERENCES principals,
    CHECK ((project IS NOT NULL AND principal IS NOT NULL) = (event IN ('granted', 'revoked')))
);

GRANT SELECT ON read_extensions, project_action_grants TO spitzli_api;
ALTER TABLE project_action_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_action_grant ON project_action_grants FOR SELECT TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);
