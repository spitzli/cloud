CREATE TABLE workload_log_grants (
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL REFERENCES principals,
    PRIMARY KEY (project, app, principal),
    FOREIGN KEY (project, app) REFERENCES apps
);
ALTER TABLE workload_log_grants ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON workload_log_grants TO spitzli_api;
CREATE POLICY api_app_log_grant ON workload_log_grants FOR SELECT TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

CREATE TABLE workload_log_grant_audit (
    time timestamptz NOT NULL DEFAULT clock_timestamp(),
    database_operator name NOT NULL DEFAULT session_user,
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL,
    event text NOT NULL CHECK (event IN ('granted', 'revoked'))
);

CREATE TABLE workload_log_access (
    request_id text PRIMARY KEY CHECK (request_id ~ '^[0-9a-f]{32}$'),
    time timestamptz NOT NULL DEFAULT clock_timestamp(),
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL,
    generation bigint NOT NULL,
    mode text NOT NULL CHECK (mode IN ('history', 'follow')),
    FOREIGN KEY (project, app) REFERENCES apps
);
ALTER TABLE workload_log_access ENABLE ROW LEVEL SECURITY;
GRANT INSERT ON workload_log_access TO spitzli_api;
CREATE POLICY api_app_log_access ON workload_log_access FOR INSERT TO spitzli_api WITH CHECK (
    EXISTS (
        SELECT 1 FROM workload_log_grants g
         WHERE (g.project, g.app, g.principal) =
            (workload_log_access.project, workload_log_access.app, workload_log_access.principal)
    )
);
