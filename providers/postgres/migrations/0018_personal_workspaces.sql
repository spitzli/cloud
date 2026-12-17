CREATE TABLE personal_workspaces (
    principal bigint PRIMARY KEY REFERENCES principals,
    workspace bigint NOT NULL UNIQUE REFERENCES organizations,
    default_project bigint NOT NULL UNIQUE REFERENCES projects
);

ALTER TABLE personal_workspaces ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON personal_workspaces TO spitzli_api;
CREATE POLICY api_personal_workspace ON personal_workspaces FOR SELECT TO spitzli_api USING (
    principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

ALTER TABLE principals ENABLE ROW LEVEL SECURITY;
GRANT SELECT (id, kind) ON principals TO spitzli_api;
CREATE POLICY api_own_principal ON principals FOR SELECT TO spitzli_api USING (
    id = NULLIF(current_setting('cloud.principal', true), '')::bigint
);

CREATE POLICY api_account_projects ON projects FOR SELECT TO spitzli_api USING (
    current_setting('cloud.account_listing', true) = '1'
    AND current_setting('cloud.project', true) = ''
    AND EXISTS (
        SELECT 1 FROM project_roles r
        WHERE r.project = projects.id AND (
            r.principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
            OR EXISTS (
                SELECT 1 FROM teams t JOIN members m ON m.team = t.id
                WHERE t.id = r.team AND t.organization = projects.organization
                    AND m.principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
            )
        )
    )
);

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON organizations TO spitzli_api;
CREATE POLICY api_account_workspaces ON organizations FOR SELECT TO spitzli_api USING (
    current_setting('cloud.account_listing', true) = '1'
    AND current_setting('cloud.project', true) = ''
    AND EXISTS (SELECT 1 FROM projects p WHERE p.organization = organizations.id)
);

CREATE FUNCTION ensure_personal_workspace(
    candidate_principal bigint, candidate_workspace bigint, candidate_project bigint, correlation text
) RETURNS TABLE (workspace_id bigint, project_id bigint, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    identity_issuer text := current_setting('cloud.issuer', true);
    identity_subject text := current_setting('cloud.subject', true);
    account_principal bigint;
    account_kind text;
BEGIN
    IF identity_issuer IS NULL OR identity_issuer = ''
        OR identity_subject IS NULL OR length(identity_subject) NOT BETWEEN 1 AND 256
    THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(3940505264);

    SELECT p.id, p.kind INTO account_principal, account_kind
    FROM public.identities i JOIN public.principals p ON p.id = i.principal
    WHERE i.issuer = identity_issuer AND i.subject = identity_subject;

    IF account_principal IS NULL THEN
        account_principal := candidate_principal;
        INSERT INTO public.principals (id, kind) VALUES (account_principal, 'user');
        INSERT INTO public.identities (issuer, subject, principal)
            VALUES (identity_issuer, identity_subject, account_principal);
    ELSIF account_kind <> 'user' THEN
        RETURN;
    ELSE
        RETURN QUERY SELECT w.workspace, w.default_project, false
            FROM public.personal_workspaces w WHERE w.principal = account_principal;
        IF FOUND THEN
            RETURN;
        END IF;
    END IF;

    INSERT INTO public.organizations (id) VALUES (candidate_workspace);
    INSERT INTO public.projects (id, organization, quota) VALUES (candidate_project, candidate_workspace, 1);
    INSERT INTO public.project_roles (project, principal, role) VALUES (candidate_project, account_principal, 'deployer');
    INSERT INTO public.personal_workspaces VALUES (account_principal, candidate_workspace, candidate_project);
    INSERT INTO public.audit (project, actor, action, request_id)
        VALUES (candidate_project, account_principal, 'iam.personal_workspace.created', correlation);
    RETURN QUERY SELECT candidate_workspace, candidate_project, true;
END;
$$;

REVOKE ALL ON FUNCTION ensure_personal_workspace(bigint, bigint, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_personal_workspace(bigint, bigint, bigint, text) TO spitzli_api;
