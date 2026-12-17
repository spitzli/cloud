GRANT USAGE ON SCHEMA public TO spitzli_api, spitzli_worker;

GRANT SELECT ON identities, teams, members, project_roles TO spitzli_api;
GRANT SELECT ON projects, apps, operations, idempotency, outbox TO spitzli_api;
GRANT UPDATE (reserved) ON projects TO spitzli_api;
GRANT UPDATE (image, replicas, generation, state) ON apps TO spitzli_api;
GRANT INSERT ON apps, operations, idempotency, outbox, audit TO spitzli_api;

GRANT SELECT ON projects, apps, operations, outbox TO spitzli_worker;
GRANT UPDATE (reserved) ON projects TO spitzli_worker;
GRANT UPDATE (state, external_ref, observed_generation) ON apps TO spitzli_worker;
GRANT UPDATE (state, attempts, failure, due, lease_until, provider_started) ON operations TO spitzli_worker;
GRANT INSERT ON outbox TO spitzli_worker;
GRANT SELECT, UPDATE ON cloud_id_clock TO spitzli_api, spitzli_worker;
GRANT SELECT ON cloud_schema TO spitzli_api, spitzli_worker;

ALTER TABLE identities ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_identity ON identities FOR SELECT TO spitzli_api USING (
    issuer = current_setting('cloud.issuer', true) AND subject = current_setting('cloud.subject', true)
);

ALTER TABLE members ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_membership ON members FOR SELECT TO spitzli_api USING (
    principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_team ON teams FOR SELECT TO spitzli_api USING (
    EXISTS (SELECT 1 FROM members WHERE members.team = teams.id)
);

ALTER TABLE project_roles ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_project_role ON project_roles FOR SELECT TO spitzli_api USING (
    (NULLIF(current_setting('cloud.project', true), '') IS NULL
        OR project = NULLIF(current_setting('cloud.project', true), '')::bigint)
    AND (principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
        OR EXISTS (SELECT 1 FROM members WHERE members.team = project_roles.team))
);

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_project ON projects TO spitzli_api USING (
    id = NULLIF(current_setting('cloud.project', true), '')::bigint
);
CREATE POLICY worker_project ON projects TO spitzli_worker USING (true);

ALTER TABLE apps ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_app ON apps TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);
CREATE POLICY worker_app ON apps TO spitzli_worker USING (true);

ALTER TABLE operations ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_operation ON operations TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
) WITH CHECK (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
);
CREATE POLICY worker_operation ON operations TO spitzli_worker USING (true);

ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_event ON outbox TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);
CREATE POLICY worker_event ON outbox TO spitzli_worker USING (true);

ALTER TABLE idempotency ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_idempotency ON idempotency TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

ALTER TABLE audit ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_audit ON audit FOR INSERT TO spitzli_api WITH CHECK (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
    AND actor = NULLIF(current_setting('cloud.principal', true), '')::bigint
);
