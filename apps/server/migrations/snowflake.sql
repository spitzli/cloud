CREATE TABLE organizations (id bigint PRIMARY KEY CHECK (id > 0));
CREATE TABLE projects (
    id bigint PRIMARY KEY CHECK (id > 0),
    organization bigint NOT NULL REFERENCES organizations,
    quota integer NOT NULL CHECK (quota >= 0),
    reserved integer NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND quota)
);
CREATE TABLE principals (
    id bigint PRIMARY KEY CHECK (id > 0),
    kind text NOT NULL CHECK (kind IN ('user', 'service'))
);
CREATE TABLE identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    principal bigint NOT NULL REFERENCES principals,
    PRIMARY KEY (issuer, subject)
);
CREATE TABLE teams (
    id bigint PRIMARY KEY CHECK (id > 0),
    organization bigint NOT NULL REFERENCES organizations
);
CREATE TABLE members (
    team bigint NOT NULL REFERENCES teams,
    principal bigint NOT NULL REFERENCES principals,
    PRIMARY KEY (team, principal)
);
CREATE TABLE project_roles (
    project bigint NOT NULL REFERENCES projects,
    principal bigint REFERENCES principals,
    team bigint REFERENCES teams,
    role text NOT NULL CHECK (role IN ('viewer', 'deployer')),
    CHECK ((principal IS NULL) <> (team IS NULL)),
    UNIQUE NULLS NOT DISTINCT (project, principal, team, role)
);
CREATE TABLE apps (
    project bigint NOT NULL REFERENCES projects,
    id bigint NOT NULL CHECK (id > 0),
    name text NOT NULL,
    image text NOT NULL,
    replicas integer NOT NULL CHECK (replicas BETWEEN 1 AND 10),
    generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 4294967295),
    observed_generation bigint NOT NULL DEFAULT 0,
    state integer NOT NULL CHECK (state BETWEEN 1 AND 5),
    provider text NOT NULL,
    external_ref text,
    PRIMARY KEY (project, id),
    UNIQUE (id)
);
CREATE TABLE operations (
    project bigint NOT NULL,
    id bigint NOT NULL CHECK (id > 0),
    app bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    action text NOT NULL,
    generation bigint NOT NULL,
    state integer NOT NULL DEFAULT 1 CHECK (state BETWEEN 1 AND 5),
    attempts integer NOT NULL DEFAULT 0,
    failure integer,
    due timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    PRIMARY KEY (project, id),
    FOREIGN KEY (project, app) REFERENCES apps,
    UNIQUE (project, app, generation)
);
CREATE INDEX operations_due ON operations (due, project, id) WHERE state IN (1, 2);
CREATE TABLE idempotency (
    project bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    action text NOT NULL,
    key text NOT NULL,
    intent bytea NOT NULL,
    operation bigint NOT NULL,
    PRIMARY KEY (project, actor, action, key),
    FOREIGN KEY (project, operation) REFERENCES operations
);
CREATE TABLE outbox (
    project bigint NOT NULL,
    operation bigint NOT NULL,
    cursor integer NOT NULL CHECK (cursor > 0),
    event_id bigint NOT NULL UNIQUE CHECK (event_id > 0),
    state integer NOT NULL,
    attempts integer NOT NULL,
    failure integer,
    PRIMARY KEY (project, operation, cursor),
    FOREIGN KEY (project, operation) REFERENCES operations
);
CREATE TABLE audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    time timestamptz NOT NULL DEFAULT now(),
    project bigint NOT NULL REFERENCES projects,
    actor bigint NOT NULL REFERENCES principals,
    action text NOT NULL,
    operation bigint,
    FOREIGN KEY (project, operation) REFERENCES operations
);

CREATE TABLE cloud_id_clock (
    slot boolean PRIMARY KEY CHECK (slot),
    last_ms bigint NOT NULL,
    sequence integer NOT NULL CHECK (sequence BETWEEN 0 AND 4095)
);
INSERT INTO cloud_id_clock VALUES (true, 0, 0);
