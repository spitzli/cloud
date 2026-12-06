CREATE TABLE identity_link_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    principal bigint NOT NULL REFERENCES principals,
    source_issuer text NOT NULL,
    source_subject text NOT NULL,
    target_issuer text NOT NULL,
    target_subject text NOT NULL,
    database_operator name NOT NULL DEFAULT session_user,
    linked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX identity_link_audit_principal ON identity_link_audit (principal, id);
