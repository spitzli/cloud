CREATE TABLE workspace_roles (
    workspace bigint NOT NULL REFERENCES organizations,
    id bigint NOT NULL CHECK (id > 0),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80
        AND lower(btrim(name)) NOT IN ('owner','viewer','operator','deployer')),
    permissions text[] NOT NULL CHECK (
        cardinality(permissions) BETWEEN 1 AND 4
        AND array_position(permissions, NULL) IS NULL
        AND permissions <@ ARRAY['apps.read', 'apps.create', 'apps.update', 'apps.delete']
        AND cardinality(permissions) = ('apps.read'=ANY(permissions))::integer
            + ('apps.create'=ANY(permissions))::integer + ('apps.update'=ANY(permissions))::integer
            + ('apps.delete'=ANY(permissions))::integer
    ),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    disabled_at timestamptz,
    PRIMARY KEY (workspace, id)
);
CREATE UNIQUE INDEX workspace_active_role_name
    ON workspace_roles (workspace,lower(btrim(name))) WHERE disabled_at IS NULL;

ALTER TABLE workspace_memberships
    DROP CONSTRAINT workspace_memberships_role_check,
    ALTER COLUMN role DROP NOT NULL,
    ADD COLUMN custom_role bigint,
    ADD FOREIGN KEY (workspace,custom_role) REFERENCES workspace_roles (workspace,id),
    ADD CHECK ((role IS NOT NULL AND role IN ('viewer','operator','deployer') AND custom_role IS NULL)
            OR (role IS NULL AND custom_role IS NOT NULL));

ALTER TABLE workspace_invitations
    DROP CONSTRAINT workspace_invitations_role_check,
    ALTER COLUMN role DROP NOT NULL,
    ADD COLUMN custom_role bigint,
    ADD COLUMN role_revision integer,
    ADD FOREIGN KEY (workspace,custom_role) REFERENCES workspace_roles (workspace,id),
    ADD CHECK ((role IS NOT NULL AND role IN ('viewer','operator','deployer') AND custom_role IS NULL AND role_revision IS NULL)
            OR (role IS NULL AND custom_role IS NOT NULL AND role_revision IS NOT NULL AND role_revision > 0));

ALTER TABLE workspace_membership_audit
    DROP CONSTRAINT workspace_membership_audit_action_check,
    ADD COLUMN role_ref text,
    ADD CHECK (action IN ('workspace.invite.created','workspace.member.joined','workspace.member.revoked','workspace.member.role_changed'));

CREATE TABLE workspace_role_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace bigint NOT NULL,
    role bigint NOT NULL,
    actor bigint NOT NULL REFERENCES principals,
    revision integer NOT NULL,
    action text NOT NULL CHECK (action IN ('workspace.role.created','workspace.role.updated','workspace.role.disabled')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (workspace,role) REFERENCES workspace_roles (workspace,id)
);

ALTER TABLE workspace_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_role_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON workspace_roles TO spitzli_api;

CREATE POLICY api_workspace_role ON workspace_roles FOR SELECT TO spitzli_api USING (
    EXISTS (SELECT 1 FROM personal_workspaces w WHERE w.workspace=workspace_roles.workspace)
    OR EXISTS (
        SELECT 1 FROM workspace_memberships m
        WHERE m.workspace=workspace_roles.workspace AND m.custom_role=workspace_roles.id
          AND m.principal=NULLIF(current_setting('cloud.principal',true),'')::bigint AND m.revoked_at IS NULL
    )
);

ALTER POLICY api_workspace_project_member ON projects USING (
    current_setting('cloud.account_listing',true)='1' AND current_setting('cloud.project',true)=''
    AND EXISTS (
        SELECT 1 FROM workspace_memberships m
        WHERE m.workspace=projects.organization AND m.principal=NULLIF(current_setting('cloud.principal',true),'')::bigint
          AND m.revoked_at IS NULL AND (m.role IS NOT NULL OR EXISTS (
            SELECT 1 FROM workspace_roles r WHERE (r.workspace,r.id)=(m.workspace,m.custom_role) AND r.disabled_at IS NULL
          ))
    )
);

-- Permission changes wait for decisions that have locked the role.
CREATE FUNCTION workspace_custom_role_allows(project_id bigint, caller bigint, requested text) RETURNS boolean
LANGUAGE sql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT $3=ANY(r.permissions) AND r.disabled_at IS NULL
      FROM public.projects p
      JOIN public.workspace_memberships m ON m.workspace=p.organization
      JOIN public.workspace_roles r ON (r.workspace,r.id)=(m.workspace,m.custom_role)
      JOIN public.identities i ON i.principal=m.principal
      WHERE p.id=$1 AND p.id::text=current_setting('cloud.project',true) AND m.principal=$2 AND m.revoked_at IS NULL
        AND i.issuer=current_setting('cloud.issuer',true) AND i.subject=current_setting('cloud.subject',true)
      FOR SHARE OF r;
$$;
REVOKE ALL ON FUNCTION workspace_custom_role_allows(bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION workspace_custom_role_allows(bigint,bigint,text) TO spitzli_api;

CREATE FUNCTION create_workspace_role(workspace_id bigint, role_id bigint, title text, actions text[], correlation text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.workspace_roles WHERE workspace=$1 AND disabled_at IS NULL
               AND lower(btrim(name))=lower(btrim($3))) THEN RETURN -1; END IF;
    INSERT INTO public.workspace_roles (workspace,id,name,permissions) VALUES ($1,$2,$3,$4);
    INSERT INTO public.workspace_role_audit (workspace,role,actor,revision,action,request_id)
        VALUES ($1,$2,public.workspace_account_principal(),1,'workspace.role.created',$5);
    RETURN 1;
END;
$$;
REVOKE ALL ON FUNCTION create_workspace_role(bigint,bigint,text,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_workspace_role(bigint,bigint,text,text[],text) TO spitzli_api;

-- An absent action list denotes disable. A disabled role is retained in audit history.
CREATE FUNCTION change_workspace_role(
    workspace_id bigint, role_id bigint, expected_revision integer, title text, actions text[], correlation text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    current_revision integer;
    new_revision integer;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    SELECT revision INTO current_revision FROM public.workspace_roles
      WHERE workspace=$1 AND id=$2 AND disabled_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF current_revision IS DISTINCT FROM $3 THEN RETURN 0; END IF;
    IF $5 IS NOT NULL AND EXISTS (SELECT 1 FROM public.workspace_roles WHERE workspace=$1 AND id<>$2
        AND disabled_at IS NULL AND lower(btrim(name))=lower(btrim($4))) THEN RETURN -1; END IF;
    UPDATE public.workspace_roles
      SET revision=revision+1, name=COALESCE($4,name), permissions=COALESCE($5,permissions),
          disabled_at=CASE WHEN $5 IS NULL THEN clock_timestamp() ELSE NULL END
      WHERE workspace=$1 AND id=$2 RETURNING revision INTO new_revision;
    INSERT INTO public.workspace_role_audit (workspace,role,actor,revision,action,request_id)
        VALUES ($1,$2,public.workspace_account_principal(),new_revision,
            CASE WHEN $5 IS NULL THEN 'workspace.role.disabled' ELSE 'workspace.role.updated' END,$6);
    RETURN new_revision;
END;
$$;
REVOKE ALL ON FUNCTION change_workspace_role(bigint,bigint,integer,text,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_workspace_role(bigint,bigint,integer,text,text[],text) TO spitzli_api;

CREATE FUNCTION change_workspace_member_role(
    workspace_id bigint, member_id bigint, predefined text, custom_id bigint, expected_revision integer, correlation text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    current_revision integer;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    IF $4 IS NOT NULL THEN
        SELECT revision INTO current_revision FROM public.workspace_roles
          WHERE workspace=$1 AND id=$4 AND disabled_at IS NULL;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF current_revision IS DISTINCT FROM $5 THEN RETURN 0; END IF;
    END IF;
    UPDATE public.workspace_memberships SET role=$3,custom_role=$4
      WHERE workspace=$1 AND principal=$2 AND revoked_at IS NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,action,request_id,role_ref)
      VALUES ($1,public.workspace_account_principal(),$2,'workspace.member.role_changed',$6,COALESCE($3,$4::text));
    RETURN 1;
END;
$$;
REVOKE ALL ON FUNCTION change_workspace_member_role(bigint,bigint,text,bigint,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION change_workspace_member_role(bigint,bigint,text,bigint,integer,text) TO spitzli_api;

CREATE FUNCTION invite_workspace_member(
    workspace_id bigint, invitation_id bigint, secret_hash bytea, recipient text,
    predefined text, custom_id bigint, expected_revision integer, correlation text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    current_revision integer;
    issued timestamptz;
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    IF $6 IS NOT NULL THEN
        SELECT revision INTO current_revision FROM public.workspace_roles
          WHERE workspace=$1 AND id=$6 AND disabled_at IS NULL;
        IF NOT FOUND THEN RETURN NULL; END IF;
        IF current_revision IS DISTINCT FROM $7 THEN RETURN 0; END IF;
    END IF;
    issued := clock_timestamp();
    INSERT INTO public.workspace_invitations
        (id,workspace,token_hash,email,role,custom_role,role_revision,created_by,created_at,expires_at)
        VALUES ($2,$1,$3,$4,$5,$6,current_revision,actor_id,issued,issued+interval '24 hours');
    INSERT INTO public.workspace_membership_audit (workspace,actor,invitation,action,request_id,role_ref)
        VALUES ($1,actor_id,$2,'workspace.invite.created',$8,COALESCE($5,$6::text));
    RETURN extract(epoch FROM issued+interval '24 hours')::bigint;
END;
$$;
DROP FUNCTION invite_workspace_member(bigint,bigint,bytea,text,text,text);
REVOKE ALL ON FUNCTION invite_workspace_member(bigint,bigint,bytea,text,text,bigint,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION invite_workspace_member(bigint,bigint,bytea,text,text,bigint,integer,text) TO spitzli_api;

CREATE OR REPLACE FUNCTION accept_workspace_invitation(secret_hash bytea, verified_email text, correlation text)
RETURNS TABLE (workspace_id bigint, principal_id bigint, workspace_role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor_id bigint := public.workspace_account_principal();
    target_workspace bigint;
    invitation public.workspace_invitations%ROWTYPE;
    membership public.workspace_memberships%ROWTYPE;
    checked_at timestamptz;
BEGIN
    IF actor_id IS NULL THEN RETURN; END IF;
    SELECT i.workspace INTO target_workspace FROM public.workspace_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=target_workspace FOR UPDATE;
    SELECT * INTO invitation FROM public.workspace_invitations i WHERE i.token_hash=$1 FOR UPDATE;
    checked_at := clock_timestamp();
    IF NOT FOUND OR invitation.email<>$2 OR invitation.expires_at<=checked_at
        OR invitation.accepted_at IS NOT NULL OR invitation.revoked_at IS NOT NULL
        OR EXISTS (SELECT 1 FROM public.personal_workspaces w WHERE w.workspace=target_workspace AND w.principal=actor_id)
    THEN
        RETURN;
    END IF;
    IF invitation.custom_role IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.workspace_roles r WHERE (r.workspace,r.id)=(target_workspace,invitation.custom_role)
          AND r.revision=invitation.role_revision AND r.disabled_at IS NULL
    ) THEN RETURN; END IF;
    SELECT m.* INTO membership FROM public.workspace_memberships m
      WHERE m.workspace=target_workspace AND m.principal=actor_id FOR UPDATE;
    IF FOUND AND (membership.revoked_at IS NULL OR invitation.created_at<=membership.revoked_at) THEN RETURN; END IF;
    INSERT INTO public.workspace_memberships (workspace,principal,email,role,custom_role,joined_at)
      VALUES (target_workspace,actor_id,invitation.email,invitation.role,invitation.custom_role,checked_at)
      ON CONFLICT (workspace,principal) DO UPDATE SET
        email=excluded.email,role=excluded.role,custom_role=excluded.custom_role,joined_at=excluded.joined_at,revoked_at=NULL;
    UPDATE public.workspace_invitations SET accepted_at=checked_at,accepted_by=actor_id WHERE id=invitation.id;
    INSERT INTO public.workspace_membership_audit (workspace,actor,target,invitation,action,request_id,role_ref)
        VALUES (target_workspace,actor_id,actor_id,invitation.id,'workspace.member.joined',$3,
          COALESCE(invitation.role,invitation.custom_role::text));
    RETURN QUERY SELECT target_workspace,actor_id,COALESCE(invitation.role,invitation.custom_role::text);
END;
$$;
