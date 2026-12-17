CREATE TABLE github_console_connections (
    project bigint NOT NULL,
    app bigint NOT NULL,
    binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
    verified_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project, app),
    FOREIGN KEY (project, app) REFERENCES apps(project, id)
);

CREATE TABLE github_console_flows (
    project bigint NOT NULL,
    app bigint NOT NULL,
    principal bigint NOT NULL REFERENCES principals(id),
    state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
    session_sha256 text NOT NULL CHECK (session_sha256 ~ '^[0-9a-f]{64}$'),
    binding_sha256 text NOT NULL CHECK (binding_sha256 ~ '^[0-9a-f]{64}$'),
    verifier text NOT NULL CHECK (verifier ~ '^[A-Za-z0-9_-]{43}$'),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    expires_at timestamptz NOT NULL,
    claimed boolean NOT NULL DEFAULT false,
    PRIMARY KEY (project, app),
    FOREIGN KEY (project, app) REFERENCES apps(project, id)
);

ALTER TABLE github_console_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE github_console_flows ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON github_console_connections, github_console_flows TO spitzli_api;
CREATE POLICY api_github_console_connections ON github_console_connections TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);
CREATE POLICY api_github_console_flows ON github_console_flows TO spitzli_api USING (
    project = NULLIF(current_setting('cloud.project', true), '')::bigint
);
