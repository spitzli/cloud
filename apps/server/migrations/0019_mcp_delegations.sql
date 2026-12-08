CREATE TABLE mcp_delegations (
    id bigint PRIMARY KEY CHECK (id > 0),
    principal bigint NOT NULL REFERENCES principals,
    issuer text NOT NULL,
    subject text NOT NULL,
    client_id text NOT NULL,
    auth_request text NOT NULL,
    code_hash bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
    token_hash bytea UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    created_request_id text NOT NULL CHECK (created_request_id ~ '^[0-9a-f]{32}$'),
    activated_request_id text CHECK (activated_request_id ~ '^[0-9a-f]{32}$'),
    revoked_request_id text CHECK (revoked_request_id ~ '^[0-9a-f]{32}$'),
    UNIQUE (issuer, client_id, auth_request)
);

CREATE INDEX mcp_delegations_owner ON mcp_delegations (principal, id);

CREATE TABLE mcp_delegation_permissions (
    delegation bigint NOT NULL REFERENCES mcp_delegations,
    project bigint NOT NULL REFERENCES projects,
    action text NOT NULL CHECK (action IN ('apps.read')),
    PRIMARY KEY (delegation, project, action)
);

ALTER TABLE mcp_delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_delegation_permissions ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON mcp_delegations, mcp_delegation_permissions TO spitzli_api;
GRANT UPDATE (token_hash, revoked_at, activated_request_id, revoked_request_id) ON mcp_delegations TO spitzli_api;

CREATE POLICY api_mcp_delegation ON mcp_delegations TO spitzli_api USING (
    principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);
CREATE POLICY api_mcp_permissions ON mcp_delegation_permissions TO spitzli_api USING (
    EXISTS (SELECT 1 FROM mcp_delegations d WHERE d.id = delegation)
);
