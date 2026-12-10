ALTER TABLE app_builds ADD COLUMN github_delivery text,
    ADD COLUMN github_payload_sha256 text,
    ADD CONSTRAINT app_build_github_origin CHECK (
        (github_delivery IS NULL AND github_payload_sha256 IS NULL)
        OR (github_delivery IS NOT NULL AND github_payload_sha256 IS NOT NULL
            AND github_delivery ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
            AND github_payload_sha256 ~ '^[0-9a-f]{64}$')
    ),
    ADD UNIQUE (project, app, id);
CREATE UNIQUE INDEX app_build_github_delivery ON app_builds(project,app,github_delivery)
    WHERE github_delivery IS NOT NULL;
CREATE UNIQUE INDEX app_build_github_commit ON app_builds(project,app,commit_hash)
    WHERE github_delivery IS NOT NULL;

CREATE TABLE build_webhook_actors (
    project bigint PRIMARY KEY,
    app bigint NOT NULL,
    principal bigint NOT NULL UNIQUE REFERENCES principals(id),
    FOREIGN KEY (project,app) REFERENCES apps(project,id)
);
ALTER TABLE build_webhook_actors ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON build_webhook_actors TO spitzli_api;
CREATE POLICY api_build_webhook_actor ON build_webhook_actors FOR SELECT TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);

CREATE TABLE build_log_grants (
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL REFERENCES principals(id),
    PRIMARY KEY (project, app, principal),
    FOREIGN KEY (project,app) REFERENCES apps(project,id)
);
ALTER TABLE build_log_grants ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON build_log_grants TO spitzli_api;
CREATE POLICY api_build_log_grant ON build_log_grants FOR SELECT TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

CREATE TABLE build_log_grant_audit (
    time timestamptz NOT NULL DEFAULT clock_timestamp(),
    database_operator name NOT NULL DEFAULT session_user,
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL,
    event text NOT NULL CHECK (event IN ('granted', 'revoked'))
);

CREATE TABLE build_logs (
    project bigint NOT NULL,
    app bigint NOT NULL,
    build bigint NOT NULL,
    text text NOT NULL CHECK (octet_length(text) <= 32768),
    truncated boolean NOT NULL,
    PRIMARY KEY (project, build),
    FOREIGN KEY (project,app,build) REFERENCES app_builds(project,app,id)
);
ALTER TABLE build_logs ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON build_logs TO spitzli_api;
CREATE POLICY api_build_log_read ON build_logs FOR SELECT TO spitzli_api USING (
    EXISTS (SELECT 1 FROM build_log_grants g WHERE (g.project,g.app)=(build_logs.project,build_logs.app))
);
CREATE POLICY api_build_log_write ON build_logs FOR INSERT TO spitzli_api WITH CHECK (
    EXISTS (SELECT 1 FROM app_builds b WHERE (b.project,b.app,b.id)=(build_logs.project,build_logs.app,build_logs.build)
        AND b.actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
        AND b.state IN (3,4))
);

ALTER TABLE audit ADD COLUMN request_id text CHECK (request_id ~ '^[0-9a-f]{32}$');
