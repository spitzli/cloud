CREATE TABLE workspace_memberships (
    workspace bigint NOT NULL REFERENCES organizations,
    principal bigint NOT NULL REFERENCES principals,
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    role text NOT NULL CHECK (role IN ('viewer', 'deployer')),
    joined_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (workspace, principal)
);

CREATE INDEX workspace_memberships_principal ON workspace_memberships (principal, workspace);

CREATE TABLE workspace_invitations (
    id bigint PRIMARY KEY CHECK (id > 0),
    workspace bigint NOT NULL REFERENCES organizations,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    role text NOT NULL CHECK (role IN ('viewer', 'deployer')),
    created_by bigint NOT NULL REFERENCES principals,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    accepted_at timestamptz,
    accepted_by bigint REFERENCES principals
);

CREATE TABLE workspace_membership_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace bigint NOT NULL REFERENCES organizations,
    actor bigint NOT NULL REFERENCES principals,
    target bigint REFERENCES principals,
    invitation bigint REFERENCES workspace_invitations,
    action text NOT NULL CHECK (action IN ('workspace.invite.created', 'workspace.member.joined', 'workspace.member.revoked')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_membership_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_delegation_permissions ADD COLUMN revoked_at timestamptz;
GRANT SELECT ON workspace_memberships TO spitzli_api;

CREATE POLICY api_workspace_member ON workspace_memberships FOR SELECT TO spitzli_api USING (
    principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
    OR EXISTS (SELECT 1 FROM personal_workspaces w WHERE w.workspace = workspace_memberships.workspace)
);

CREATE POLICY api_workspace_project_member ON projects FOR SELECT TO spitzli_api USING (
    current_setting('cloud.account_listing', true) = '1'
    AND current_setting('cloud.project', true) = ''
    AND EXISTS (
        SELECT 1 FROM workspace_memberships m WHERE m.workspace = projects.organization
          AND m.principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
          AND m.revoked_at IS NULL
    )
);

CREATE POLICY api_unrevoked_workspace_project ON projects AS RESTRICTIVE TO spitzli_api USING (
    NOT EXISTS (
        SELECT 1 FROM workspace_memberships m WHERE m.workspace = projects.organization
          AND m.principal = NULLIF(current_setting('cloud.principal', true), '')::bigint
          AND m.revoked_at IS NOT NULL
    )
);

-- Used by projectless extension discovery, whose independent grants need the same deny.
CREATE FUNCTION workspace_project_blocked(project_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_memberships m JOIN public.projects p ON p.organization=m.workspace
        WHERE p.id=$1 AND m.principal=NULLIF(current_setting('cloud.principal', true),'')::bigint
          AND m.revoked_at IS NOT NULL
    );
$$;
REVOKE ALL ON FUNCTION workspace_project_blocked(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_project_blocked(bigint) TO spitzli_api;

-- Lock the membership until the request transaction ends so a committed removal
-- takes effect on the next project-scoped decision.
CREATE FUNCTION workspace_project_membership(project_id bigint, caller bigint) RETURNS boolean
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT m.revoked_at IS NOT NULL
      FROM public.workspace_memberships m JOIN public.projects p ON p.organization=m.workspace
      JOIN public.identities i ON i.principal=m.principal
      WHERE p.id=$1 AND m.principal=$2 AND p.id::text=current_setting('cloud.project',true)
        AND i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true)
      FOR SHARE OF m;
$$;
REVOKE ALL ON FUNCTION workspace_project_membership(bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_project_membership(bigint,bigint) TO spitzli_api;

CREATE FUNCTION workspace_account_principal() RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT i.principal FROM public.identities i JOIN public.principals p ON p.id=i.principal
      WHERE i.issuer=current_setting('cloud.issuer',true)
        AND i.subject=current_setting('cloud.subject',true)
        AND i.principal=NULLIF(current_setting('cloud.principal',true),'')::bigint
        AND p.kind='user';
$$;
REVOKE ALL ON FUNCTION workspace_account_principal() FROM PUBLIC;

CREATE FUNCTION lock_owned_workspace(workspace_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM 1 FROM public.organizations w
      JOIN public.personal_workspaces p ON p.workspace=w.id
      WHERE w.id=$1 AND p.principal=public.workspace_account_principal()
      FOR UPDATE OF w;
    RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION lock_owned_workspace(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_owned_workspace(bigint) TO spitzli_api;

CREATE FUNCTION invite_workspace_member(
    workspace_id bigint, invitation_id bigint, secret_hash bytea, recipient text,
    member_role text, correlation text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    issued timestamptz;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN
        RETURN NULL;
    END IF;
    issued := clock_timestamp();
    INSERT INTO public.workspace_invitations
        (id,workspace,token_hash,email,role,created_by,created_at,expires_at)
        VALUES ($2,$1,$3,$4,$5,actor_id,issued,issued+interval '24 hours');
    INSERT INTO public.workspace_membership_audit (workspace,actor,invitation,action,request_id)
        VALUES ($1,actor_id,$2,'workspace.invite.created',$6);
    RETURN extract(epoch FROM issued+interval '24 hours')::bigint;
END;
$$;
REVOKE ALL ON FUNCTION invite_workspace_member(bigint,bigint,bytea,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invite_workspace_member(bigint,bigint,bytea,text,text,text) TO spitzli_api;

CREATE FUNCTION accept_workspace_invitation(secret_hash bytea, verified_email text, correlation text)
RETURNS TABLE (workspace_id bigint, principal_id bigint, workspace_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    target_workspace bigint;
    invitation public.workspace_invitations%ROWTYPE;
    membership public.workspace_memberships%ROWTYPE;
    checked_at timestamptz;
BEGIN
    IF actor_id IS NULL THEN
        RETURN;
    END IF;
    SELECT i.workspace INTO target_workspace FROM public.workspace_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=target_workspace FOR UPDATE;
    SELECT * INTO invitation FROM public.workspace_invitations i WHERE i.token_hash=$1 FOR UPDATE;
    checked_at := clock_timestamp();
    IF NOT FOUND OR invitation.email<>$2 OR invitation.expires_at<=checked_at
        OR invitation.accepted_at IS NOT NULL OR invitation.revoked_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM public.personal_workspaces w WHERE w.workspace=target_workspace AND w.principal=actor_id)
    THEN
        RETURN;
    END IF;
    SELECT m.* INTO membership FROM public.workspace_memberships m
      WHERE m.workspace=target_workspace AND m.principal=actor_id FOR UPDATE;
    IF FOUND AND (membership.revoked_at IS NULL OR invitation.created_at<=membership.revoked_at) THEN
        RETURN;
    END IF;
    INSERT INTO public.workspace_memberships (workspace,principal,email,role,joined_at)
      VALUES (target_workspace,actor_id,invitation.email,invitation.role,checked_at)
      ON CONFLICT (workspace,principal) DO UPDATE SET
        email=excluded.email,role=excluded.role,joined_at=excluded.joined_at,revoked_at=NULL;
    UPDATE public.workspace_invitations SET accepted_at=checked_at,accepted_by=actor_id WHERE id=invitation.id;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,invitation,action,request_id)
        VALUES (target_workspace,actor_id,actor_id,invitation.id,'workspace.member.joined',$3);
    RETURN QUERY SELECT target_workspace, actor_id, invitation.role;
END;
$$;
REVOKE ALL ON FUNCTION accept_workspace_invitation(bytea,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION accept_workspace_invitation(bytea,text,text) TO spitzli_api;

CREATE FUNCTION revoke_workspace_member(workspace_id bigint, member_id bigint, correlation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    removed_email text;
    removed_at timestamptz;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN
        RETURN NULL;
    END IF;
    UPDATE public.workspace_memberships m SET revoked_at=clock_timestamp()
      WHERE m.workspace=$1 AND m.principal=$2 AND m.revoked_at IS NULL
      RETURNING m.email,m.revoked_at INTO removed_email,removed_at;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    UPDATE public.workspace_invitations i SET revoked_at=removed_at
      WHERE i.workspace=$1 AND i.email=removed_email AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
    DELETE FROM public.project_roles r USING public.projects p
      WHERE r.project=p.id AND p.organization=$1 AND r.principal=$2;
    DELETE FROM public.members m USING public.teams t
      WHERE m.team=t.id AND t.organization=$1 AND m.principal=$2;
    DELETE FROM public.workload_log_grants g USING public.projects p
      WHERE g.project=p.id AND p.organization=$1 AND g.principal=$2;
    DELETE FROM public.build_log_grants g USING public.projects p
      WHERE g.project=p.id AND p.organization=$1 AND g.principal=$2;
    DELETE FROM public.project_action_grants g USING public.projects p
      WHERE g.project=p.id AND p.organization=$1 AND g.principal=$2;
    UPDATE public.mcp_delegation_permissions permission SET revoked_at=removed_at
      FROM public.mcp_delegations d, public.projects p
      WHERE permission.delegation=d.id AND permission.project=p.id
        AND d.principal=$2 AND p.organization=$1 AND permission.revoked_at IS NULL;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,action,request_id)
        VALUES ($1,actor_id,$2,'workspace.member.revoked',$3);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION revoke_workspace_member(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION revoke_workspace_member(bigint,bigint,text) TO spitzli_api;
