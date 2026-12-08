CREATE TABLE socket_sessions (
    ticket_hash bytea PRIMARY KEY CHECK (octet_length(ticket_hash) = 32),
    principal bigint NOT NULL REFERENCES principals ON DELETE CASCADE,
    issuer text NOT NULL,
    subject text NOT NULL,
    origin text NOT NULL,
    token_expiry bigint NOT NULL,
    expires_at timestamptz NOT NULL,
    connected boolean NOT NULL DEFAULT false,
    watch_project bigint,
    follow_project bigint
);
CREATE INDEX socket_sessions_expiry ON socket_sessions (expires_at);
CREATE INDEX socket_sessions_actor ON socket_sessions (principal, connected, expires_at);
CREATE INDEX socket_sessions_watch ON socket_sessions (watch_project, expires_at)
    WHERE watch_project IS NOT NULL;
CREATE INDEX socket_sessions_follow ON socket_sessions (follow_project, expires_at)
    WHERE follow_project IS NOT NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON socket_sessions TO spitzli_api;
