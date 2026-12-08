GRANT USAGE ON SCHEMA public TO spitzli_reporter;
GRANT SELECT ON cloud_schema TO spitzli_reporter;

CREATE TABLE github_build_reports (
    project bigint NOT NULL,
    build bigint NOT NULL,
    binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
    check_id bigint CHECK (check_id > 0),
    deployment_id bigint CHECK (deployment_id > 0),
    check_state int NOT NULL DEFAULT 0 CHECK (check_state BETWEEN 0 AND 4),
    deployment_state int NOT NULL DEFAULT 0 CHECK (deployment_state BETWEEN 0 AND 4),
    fence bigint NOT NULL DEFAULT 0,
    lease_until timestamptz NOT NULL DEFAULT now(),
    check_retry_at timestamptz NOT NULL DEFAULT now(),
    deployment_retry_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project, build),
    FOREIGN KEY (project,build) REFERENCES app_builds(project,id),
    CHECK ((check_id IS NULL) = (check_state = 0)),
    CHECK ((deployment_id IS NULL) = (deployment_state = 0))
);
CREATE INDEX github_build_reports_due ON github_build_reports(project,binding_sha256,lease_until,build)
    WHERE check_state NOT IN (3,4) OR (check_state = 3 AND deployment_state NOT IN (3,4));

ALTER TABLE github_build_reports ENABLE ROW LEVEL SECURITY;
GRANT INSERT (project,build,binding_sha256) ON github_build_reports TO spitzli_api;
CREATE POLICY api_report_queue ON github_build_reports FOR INSERT TO spitzli_api WITH CHECK (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND EXISTS (
        SELECT 1 FROM app_builds b JOIN build_webhook_actors a
          ON (a.project,a.app,a.principal) = (b.project,b.app,b.actor)
        WHERE (b.project,b.id) = (github_build_reports.project,github_build_reports.build)
          AND b.actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
          AND b.webhook_integration = 'github' AND b.state = 1
    )
);
GRANT SELECT, UPDATE (check_id,deployment_id,check_state,deployment_state,fence,lease_until,check_retry_at,deployment_retry_at)
    ON github_build_reports TO spitzli_reporter;
CREATE POLICY reporter_scope ON github_build_reports TO spitzli_reporter USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);

GRANT SELECT (project,id,app,commit_hash,state,operation) ON app_builds TO spitzli_reporter;
CREATE POLICY reporter_build_read ON app_builds FOR SELECT TO spitzli_reporter USING (
    EXISTS (SELECT 1 FROM github_build_reports r WHERE (r.project,r.build) = (app_builds.project,app_builds.id))
);
GRANT SELECT (project,id,app,state) ON operations TO spitzli_reporter;
CREATE POLICY reporter_operation_read ON operations FOR SELECT TO spitzli_reporter USING (
    EXISTS (SELECT 1 FROM app_builds b WHERE (b.project,b.app,b.operation) = (operations.project,operations.app,operations.id))
);
