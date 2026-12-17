ALTER TABLE workspace_memberships
    DROP CONSTRAINT workspace_memberships_check,
    ALTER COLUMN email DROP NOT NULL,
    ADD CHECK ((role IS NOT NULL AND role IN ('owner','viewer','operator','deployer') AND custom_role IS NULL)
            OR (role IS NULL AND custom_role IS NOT NULL));

INSERT INTO workspace_memberships (workspace,principal,role,joined_at)
    SELECT workspace,principal,'owner',clock_timestamp() FROM personal_workspaces
    ON CONFLICT (workspace,principal) DO UPDATE SET role='owner',custom_role=NULL,revoked_at=NULL;

INSERT INTO audit (project,actor,action)
    SELECT default_project,principal,'iam.workspace_owner.migrated' FROM personal_workspaces;

-- Replace only the automatic deployment grant that personal onboarding wrote.
DELETE FROM project_roles r USING personal_workspaces p
    WHERE (r.project,r.principal,r.role)=(p.default_project,p.principal,'deployer');

CREATE FUNCTION workspace_is_owner(workspace_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal=public.workspace_account_principal()
          AND m.role='owner' AND m.revoked_at IS NULL
    );
$$;
REVOKE ALL ON FUNCTION workspace_is_owner(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_is_owner(bigint) TO spitzli_api;

ALTER POLICY api_workspace_member ON workspace_memberships USING (
    principal=NULLIF(current_setting('cloud.principal',true),'')::bigint
    OR public.workspace_is_owner(workspace)
);

ALTER POLICY api_workspace_role ON workspace_roles USING (
    public.workspace_is_owner(workspace)
    OR EXISTS (
        SELECT 1 FROM workspace_memberships m
        WHERE m.workspace=workspace_roles.workspace AND m.custom_role=workspace_roles.id
          AND m.principal=NULLIF(current_setting('cloud.principal',true),'')::bigint AND m.revoked_at IS NULL
    )
);

CREATE OR REPLACE FUNCTION lock_owned_workspace(workspace_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.workspace_is_owner($1) THEN RETURN false; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Workspace authority changes require read committed isolation';
    END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=$1 FOR UPDATE;
    -- Ownership can change while waiting for the workspace lock.
    RETURN public.workspace_is_owner($1);
END;
$$;

-- The caller holds the workspace lock before deciding whether to remove an owner.
CREATE FUNCTION workspace_last_owner(workspace_id bigint, member_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal=$2 AND m.role='owner' AND m.revoked_at IS NULL
    ) AND NOT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal<>$2 AND m.role='owner' AND m.revoked_at IS NULL
    );
$$;
REVOKE ALL ON FUNCTION workspace_last_owner(bigint,bigint) FROM PUBLIC;

ALTER FUNCTION change_workspace_member_role(bigint,bigint,text,bigint,integer,text)
    RENAME TO change_workspace_member_role_locked;
REVOKE ALL ON FUNCTION change_workspace_member_role_locked(bigint,bigint,text,bigint,integer,text) FROM spitzli_api;

CREATE FUNCTION change_workspace_member_role(
    workspace_id bigint, member_id bigint, predefined text, custom_id bigint, expected_revision integer, correlation text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    IF $3 IS DISTINCT FROM 'owner' AND public.workspace_last_owner($1,$2) THEN RETURN -2; END IF;
    RETURN public.change_workspace_member_role_locked($1,$2,$3,$4,$5,$6);
END;
$$;
REVOKE ALL ON FUNCTION change_workspace_member_role(bigint,bigint,text,bigint,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_workspace_member_role(bigint,bigint,text,bigint,integer,text) TO spitzli_api;

ALTER FUNCTION revoke_workspace_member(bigint,bigint,text) RENAME TO revoke_workspace_member_locked;
REVOKE ALL ON FUNCTION revoke_workspace_member_locked(bigint,bigint,text) FROM spitzli_api;

CREATE FUNCTION revoke_workspace_member(workspace_id bigint, member_id bigint, correlation text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    IF public.workspace_last_owner($1,$2) THEN RETURN -2; END IF;
    IF public.revoke_workspace_member_locked($1,$2,$3) THEN
        DELETE FROM public.personal_workspaces WHERE workspace=$1 AND principal=$2;
        RETURN 1;
    END IF;
    RETURN 0;
END;
$$;
REVOKE ALL ON FUNCTION revoke_workspace_member(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION revoke_workspace_member(bigint,bigint,text) TO spitzli_api;

CREATE OR REPLACE FUNCTION ensure_personal_workspace(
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
        IF FOUND THEN RETURN; END IF;
    END IF;

    INSERT INTO public.organizations (id) VALUES (candidate_workspace);
    INSERT INTO public.projects (id, organization, quota) VALUES (candidate_project, candidate_workspace, 1);
    INSERT INTO public.workspace_memberships (workspace,principal,role,joined_at)
        VALUES (candidate_workspace,account_principal,'owner',clock_timestamp());
    INSERT INTO public.personal_workspaces VALUES (account_principal, candidate_workspace, candidate_project);
    INSERT INTO public.audit (project, actor, action, request_id)
        VALUES (candidate_project, account_principal, 'iam.personal_workspace.created', correlation);
    RETURN QUERY SELECT candidate_workspace, candidate_project, true;
END;
$$;
