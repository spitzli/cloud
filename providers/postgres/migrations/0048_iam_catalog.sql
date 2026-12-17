CREATE TABLE iam_permissions (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('workspace', 'log')),
    position bigint NOT NULL UNIQUE CHECK (position > 0)
);

CREATE TABLE iam_roles (
    id text PRIMARY KEY,
    title text NOT NULL CHECK (title <> ''),
    scope text NOT NULL CHECK (scope IN ('workspace', 'project')),
    position bigint NOT NULL UNIQUE CHECK (position > 0)
);

CREATE TABLE iam_role_permissions (
    role text NOT NULL REFERENCES iam_roles,
    permission text NOT NULL REFERENCES iam_permissions,
    position bigint NOT NULL CHECK (position > 0),
    PRIMARY KEY (role, permission),
    UNIQUE (role, position)
);

-- The migration runner embeds the immutable v1 release manifest in the
-- checksummed migration. Application roles have read-only catalog access.
INSERT INTO iam_permissions (id, kind, position)
SELECT entry->>'id', entry->>'kind', position
FROM jsonb_array_elements(current_setting('cloud.iam_catalog_seed')::jsonb->'permissions')
     WITH ORDINALITY AS input(entry, position);

INSERT INTO iam_roles (id, title, scope, position)
SELECT entry->>'id', entry->>'title', entry->>'scope', position
FROM jsonb_array_elements(current_setting('cloud.iam_catalog_seed')::jsonb->'roles')
     WITH ORDINALITY AS input(entry, position);

INSERT INTO iam_role_permissions (role, permission, position)
SELECT role->>'id', permission, position
FROM jsonb_array_elements(current_setting('cloud.iam_catalog_seed')::jsonb->'roles') AS input(role)
CROSS JOIN LATERAL jsonb_array_elements_text(role->'permissions') WITH ORDINALITY AS grant_row(permission, position);

REVOKE ALL ON iam_permissions, iam_roles, iam_role_permissions FROM PUBLIC;
GRANT SELECT ON iam_permissions, iam_roles, iam_role_permissions TO spitzli_api;

ALTER TABLE workspace_memberships ADD FOREIGN KEY (role) REFERENCES iam_roles;
ALTER TABLE workspace_invitations ADD FOREIGN KEY (role) REFERENCES iam_roles;
ALTER TABLE project_roles ADD FOREIGN KEY (role) REFERENCES iam_roles;

CREATE FUNCTION validate_workspace_role_permissions() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF cardinality(NEW.permissions) = 0 OR cardinality(NEW.permissions) <> (
        SELECT count(*) FROM public.iam_permissions
        WHERE kind='workspace' AND id=ANY(NEW.permissions)
    ) THEN
        RAISE EXCEPTION 'Invalid workspace role permissions'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'workspace_roles_permissions_check';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION validate_workspace_role_permissions() FROM PUBLIC;
CREATE TRIGGER workspace_roles_validate_permissions
    BEFORE INSERT OR UPDATE OF permissions ON workspace_roles
    FOR EACH ROW EXECUTE FUNCTION validate_workspace_role_permissions();
ALTER TABLE workspace_roles DROP CONSTRAINT workspace_roles_permissions_check;
