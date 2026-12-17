GRANT USAGE ON SCHEMA public TO spitzli_builder;
GRANT SELECT ON cloud_schema TO spitzli_builder;

CREATE TABLE app_builds (
    project bigint NOT NULL,
    id bigint NOT NULL CHECK (id > 0),
    app bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals(id),
    key text NOT NULL,
    expected_generation bigint NOT NULL CHECK (expected_generation BETWEEN 1 AND 4294967294),
    commit_hash text NOT NULL CHECK (commit_hash ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
    source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    state int NOT NULL DEFAULT 1 CHECK (state BETWEEN 1 AND 4),
    attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_until timestamptz,
    image text,
    operation bigint,
    failure int,
    PRIMARY KEY (project, id),
    FOREIGN KEY (project, app) REFERENCES apps(project, id),
    FOREIGN KEY (project, operation) REFERENCES operations(project, id),
    UNIQUE (project, actor, key),
    CHECK ((state = 2) = (lease_until IS NOT NULL)),
    CHECK ((state = 3) = (image IS NOT NULL AND operation IS NOT NULL)),
    CHECK (state = 3 OR (image IS NULL AND operation IS NULL)),
    CHECK ((state = 4) = (failure IS NOT NULL))
);
CREATE UNIQUE INDEX app_builds_one_active ON app_builds(project,app) WHERE state IN (1,2);
CREATE INDEX app_builds_claimable ON app_builds(project,id) WHERE state IN (1,2);

ALTER TABLE app_builds ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_app_build_read ON app_builds FOR SELECT TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);
CREATE POLICY api_app_build_queue ON app_builds FOR INSERT TO spitzli_api WITH CHECK (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
    AND state = 1 AND attempts = 0
);
CREATE POLICY api_app_build_finish ON app_builds FOR UPDATE TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
    AND state = 2
) WITH CHECK (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
    AND state IN (3,4)
);
CREATE POLICY worker_app_build_read ON app_builds FOR SELECT TO spitzli_builder USING (true);
CREATE POLICY worker_app_build_claim ON app_builds FOR UPDATE TO spitzli_builder USING (
    state IN (1,2)
) WITH CHECK (state = 2);
GRANT SELECT, INSERT ON app_builds TO spitzli_api;
GRANT UPDATE (state, lease_until, image, operation, failure) ON app_builds TO spitzli_api;
GRANT SELECT ON app_builds TO spitzli_builder;
GRANT UPDATE (state, lease_until, attempts) ON app_builds TO spitzli_builder;

ALTER TABLE audit ADD COLUMN build bigint,
    ADD FOREIGN KEY (project, build) REFERENCES app_builds(project,id);
