-- Existing organizations.id is referenced as a workspace ID. Keep those IDs and
-- add an ownership relation between a workspace and its account or organization.
CREATE TABLE cloud_organizations (
    id bigint PRIMARY KEY CHECK (id > 0),
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    archived_at timestamptz
);

CREATE TABLE organization_memberships (
    organization bigint NOT NULL REFERENCES cloud_organizations,
    principal bigint NOT NULL REFERENCES principals,
    email text CHECK (char_length(email) BETWEEN 3 AND 254),
    role text NOT NULL CHECK (role IN ('owner','admin','member')),
    PRIMARY KEY (organization,principal)
);
CREATE INDEX organization_memberships_principal ON organization_memberships (principal, organization);

CREATE TABLE workspace_ownership (
    workspace bigint PRIMARY KEY REFERENCES organizations,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    account bigint REFERENCES principals,
    organization bigint REFERENCES cloud_organizations,
    CHECK ((account IS NULL) <> (organization IS NULL))
);
CREATE INDEX workspace_ownership_organization ON workspace_ownership (organization, workspace);

-- Some legacy workspaces lack any trustworthy ownership record. Their existing
-- grants keep working and their ownership can be resolved explicitly later.
INSERT INTO workspace_ownership (workspace,name,account)
    SELECT workspace,'Personal workspace',principal FROM personal_workspaces;

CREATE FUNCTION register_personal_workspace_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    INSERT INTO public.workspace_ownership (workspace,name,account)
        VALUES (NEW.workspace,'Personal workspace',NEW.principal);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION register_personal_workspace_owner() FROM PUBLIC;
CREATE TRIGGER personal_workspace_ownership AFTER INSERT ON personal_workspaces
FOR EACH ROW EXECUTE FUNCTION register_personal_workspace_owner();

CREATE TABLE organization_invitations (
    id bigint PRIMARY KEY CHECK (id > 0),
    organization bigint NOT NULL REFERENCES cloud_organizations,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash)=32),
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    role text NOT NULL CHECK (role IN ('owner','admin','member')),
    expires_at timestamptz NOT NULL,
    created_by bigint NOT NULL REFERENCES principals,
    accepted_by bigint REFERENCES principals,
    closed_at timestamptz
);
CREATE INDEX organization_invitations_organization ON organization_invitations (organization,id);
CREATE UNIQUE INDEX organization_one_open_invitation ON organization_invitations (organization,email) WHERE closed_at IS NULL;

CREATE TABLE organization_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization bigint REFERENCES cloud_organizations,
    workspace bigint REFERENCES organizations,
    actor bigint NOT NULL REFERENCES principals,
    target bigint,
    action text NOT NULL,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (organization IS NOT NULL OR workspace IS NOT NULL)
);
CREATE INDEX organization_audit_organization ON organization_audit (organization,id);

ALTER TABLE cloud_organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_ownership ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON workspace_ownership TO spitzli_api;
CREATE POLICY api_workspace_ownership ON workspace_ownership FOR SELECT TO spitzli_api USING (
    EXISTS (SELECT 1 FROM organizations w WHERE w.id=workspace_ownership.workspace)
);

-- Parent owners can administer workspace IAM and recover its management after
-- a member leaves. App access is still decided by project and workspace roles.
CREATE FUNCTION workspace_owner_authority(workspace_id bigint, principal_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal=$2 AND m.role='owner' AND m.revoked_at IS NULL
    ) OR EXISTS (
        SELECT 1 FROM public.workspace_ownership w
        JOIN public.cloud_organizations o ON o.id=w.organization AND o.archived_at IS NULL
        JOIN public.organization_memberships m ON m.organization=o.id
        WHERE w.workspace=$1 AND m.principal=$2 AND m.role='owner'
    );
$$;
REVOKE ALL ON FUNCTION workspace_owner_authority(bigint,bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION workspace_is_owner(workspace_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT public.workspace_owner_authority($1,public.workspace_account_principal());
$$;

CREATE OR REPLACE FUNCTION lock_owned_workspace(workspace_id bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE parent_id bigint;
DECLARE current_parent bigint;
BEGIN
    IF NOT public.workspace_is_owner($1) THEN RETURN false; END IF;
    IF current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'Workspace authority changes require read committed isolation';
    END IF;
    SELECT w.organization INTO parent_id FROM public.workspace_ownership w WHERE w.workspace=$1;
    IF parent_id IS NOT NULL THEN
        PERFORM 1 FROM public.cloud_organizations o WHERE o.id=parent_id FOR UPDATE;
    END IF;
    PERFORM 1 FROM public.organizations w WHERE w.id=$1 FOR UPDATE;
    SELECT w.organization INTO current_parent FROM public.workspace_ownership w WHERE w.workspace=$1;
    IF current_parent IS DISTINCT FROM parent_id THEN RETURN false; END IF;
    RETURN public.workspace_is_owner($1);
END;
$$;

CREATE OR REPLACE FUNCTION workspace_last_owner(workspace_id bigint, member_id bigint) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM public.workspace_ownership w WHERE w.workspace=$1 AND w.account=$2)
    OR (EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal=$2 AND m.role='owner' AND m.revoked_at IS NULL
    ) AND NOT EXISTS (
        SELECT 1 FROM public.workspace_memberships m
        WHERE m.workspace=$1 AND m.principal<>$2 AND m.role='owner' AND m.revoked_at IS NULL
    ));
$$;

-- Serialize authority mutations before evaluating the caller's role.
CREATE FUNCTION lock_cloud_organization(org_id bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller_role text;
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Organization authority changes require read committed isolation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.organization_memberships m
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal()) THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=$1 AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT m.role INTO caller_role FROM public.organization_memberships m
        WHERE m.organization=$1 AND m.principal=public.workspace_account_principal();
    RETURN caller_role;
END;
$$;
REVOKE ALL ON FUNCTION lock_cloud_organization(bigint) FROM PUBLIC;

CREATE FUNCTION list_cloud_organizations(organization_id bigint, after_id bigint)
RETURNS TABLE (id bigint,name text,slug text,role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT o.id,o.name,o.slug,m.role
    FROM public.organization_memberships m JOIN public.cloud_organizations o ON o.id=m.organization
    WHERE m.principal=public.workspace_account_principal() AND o.archived_at IS NULL
      AND ($1 IS NULL OR o.id=$1) AND o.id>$2
    ORDER BY o.id LIMIT 51;
$$;

CREATE FUNCTION create_cloud_organization(org_id bigint, org_name text, org_slug text, owner_email text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor_id bigint := public.workspace_account_principal();
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    INSERT INTO public.cloud_organizations(id,name,slug) VALUES ($1,$2,$3)
        ON CONFLICT(slug) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    INSERT INTO public.organization_memberships(organization,principal,email,role) VALUES($1,actor_id,$4,'owner');
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,actor_id,'organization.created',$5);
    RETURN 1;
END;
$$;

CREATE FUNCTION update_cloud_organization(org_id bigint, org_name text, org_slug text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    BEGIN
        UPDATE public.cloud_organizations SET name=coalesce($2,name),slug=coalesce($3,slug) WHERE id=$1;
    EXCEPTION WHEN unique_violation THEN RETURN 0;
    END;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.updated',$4);
    RETURN 1;
END;
$$;

CREATE FUNCTION archive_cloud_organization(org_id bigint, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.workspace_ownership WHERE organization=$1) THEN RETURN 0; END IF;
    UPDATE public.cloud_organizations SET archived_at=clock_timestamp() WHERE id=$1;
    INSERT INTO public.organization_audit(organization,actor,action,request_id)
        VALUES($1,public.workspace_account_principal(),'organization.archived',$2);
    RETURN 1;
END;
$$;

CREATE FUNCTION create_owned_workspace(org_id bigint, workspace_id bigint, workspace_name text, correlation text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor_id bigint := public.workspace_account_principal();
DECLARE caller_role text;
BEGIN
    IF actor_id IS NULL THEN RETURN NULL; END IF;
    IF $1 IS NOT NULL THEN
        caller_role := coalesce(public.lock_cloud_organization($1),'');
        IF caller_role NOT IN ('owner','admin') THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO public.organizations(id) VALUES ($2);
    INSERT INTO public.workspace_ownership(workspace,name,account,organization)
        VALUES ($2,$3,CASE WHEN $1 IS NULL THEN actor_id END,$1);
    INSERT INTO public.workspace_memberships(workspace,principal,role,joined_at)
        VALUES ($2,actor_id,'owner',clock_timestamp());
    INSERT INTO public.organization_audit(organization,workspace,actor,action,request_id)
        VALUES($1,$2,actor_id,'workspace.created',$4);
    RETURN $2;
END;
$$;

CREATE POLICY api_owned_workspace_catalog ON organizations FOR SELECT TO spitzli_api USING (
    current_setting('cloud.account_listing',true)='1'
    AND current_setting('cloud.project',true)=''
    AND (public.workspace_is_owner(id) OR EXISTS (
        SELECT 1 FROM workspace_memberships m WHERE m.workspace=organizations.id
          AND m.principal=NULLIF(current_setting('cloud.principal',true),'')::bigint
          AND m.revoked_at IS NULL
    ))
);

CREATE POLICY api_workspace_owner_project_catalog ON projects FOR SELECT TO spitzli_api USING (
    current_setting('cloud.account_listing',true)='1'
    AND current_setting('cloud.project',true)=''
    AND public.workspace_is_owner(organization)
);

ALTER TABLE projects ADD COLUMN account_managed boolean NOT NULL DEFAULT false;

CREATE FUNCTION create_workspace_project(workspace_id bigint, project_id bigint, project_name text, correlation text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    IF NOT public.lock_owned_workspace($1) THEN RETURN NULL; END IF;
    INSERT INTO public.projects (id,organization,name,quota,account_managed) VALUES ($2,$1,$3,1,true);
    INSERT INTO public.audit(project,actor,action,request_id)
        VALUES($2,public.workspace_account_principal(),'project.created',$4);
    RETURN $2;
END;
$$;
REVOKE ALL ON FUNCTION create_workspace_project(bigint,bigint,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_workspace_project(bigint,bigint,text,text) TO spitzli_api;

CREATE FUNCTION list_organization_workspaces(org_id bigint, after_id bigint)
RETURNS TABLE (id bigint,name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT w.workspace,w.name FROM public.workspace_ownership w
    JOIN public.cloud_organizations o ON o.id=w.organization
    JOIN public.organization_memberships m ON m.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=public.workspace_account_principal()
      AND w.workspace>$2 ORDER BY w.workspace LIMIT 51;
$$;

CREATE FUNCTION list_organization_members(org_id bigint, after_id bigint)
RETURNS TABLE (principal bigint,email text,role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT m.principal,CASE WHEN caller.role IN ('owner','admin') OR caller.principal=m.principal
                            THEN m.email END,m.role FROM public.organization_memberships m
    JOIN public.cloud_organizations o ON o.id=m.organization
    JOIN public.organization_memberships caller ON caller.organization=o.id
         AND caller.principal=public.workspace_account_principal()
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal>$2
    ORDER BY m.principal LIMIT 51;
$$;

CREATE FUNCTION change_organization_member(org_id bigint, member_id bigint, new_role text, correlation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE old_role text;
BEGIN
    IF public.lock_cloud_organization($1) IS DISTINCT FROM 'owner' THEN RETURN NULL; END IF;
    SELECT m.role INTO old_role FROM public.organization_memberships m WHERE m.organization=$1 AND m.principal=$2;
    IF NOT FOUND THEN RETURN -1; END IF;
    IF old_role='owner' AND $3 IS DISTINCT FROM 'owner' AND NOT EXISTS (
        SELECT 1 FROM public.organization_memberships m WHERE m.organization=$1 AND m.principal<>$2 AND m.role='owner'
    ) THEN RETURN 0; END IF;
    IF $3 IS NULL THEN
        DELETE FROM public.organization_memberships m WHERE m.organization=$1 AND m.principal=$2;
    ELSE
        UPDATE public.organization_memberships m SET role=$3 WHERE m.organization=$1 AND m.principal=$2;
    END IF;
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES($1,public.workspace_account_principal(),$2,
               CASE WHEN $3 IS NULL THEN 'organization.member.revoked' ELSE 'organization.member.role_changed' END,$4);
    RETURN 1;
END;
$$;

CREATE FUNCTION invite_organization_member(org_id bigint, invitation_id bigint, digest bytea, recipient text,
    invited_role text, correlation text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller_role text := public.lock_cloud_organization($1);
DECLARE expiry timestamptz := clock_timestamp() + interval '24 hours';
BEGIN
    IF caller_role IS DISTINCT FROM 'owner' AND NOT (coalesce(caller_role,'')='admin' AND $5='member') THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM public.organization_memberships m WHERE m.organization=$1 AND m.email=$4) THEN RETURN 0; END IF;
    UPDATE public.organization_invitations i SET closed_at=clock_timestamp()
        WHERE i.organization=$1 AND i.email=$4 AND i.closed_at IS NULL
          AND (caller_role='owner' OR i.role='member');
    INSERT INTO public.organization_invitations(id,organization,token_hash,email,role,expires_at,created_by)
        VALUES ($2,$1,$3,$4,$5,expiry,public.workspace_account_principal())
        ON CONFLICT(organization,email) WHERE closed_at IS NULL DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES($1,public.workspace_account_principal(),$2,'organization.invitation.created',$6);
    RETURN extract(epoch FROM expiry)::bigint;
END;
$$;

CREATE FUNCTION list_organization_invitations(org_id bigint, after_id bigint)
RETURNS TABLE (id bigint,email text,role text,expires_at bigint,status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.id,i.email,i.role,extract(epoch FROM i.expires_at)::bigint,
           CASE WHEN i.accepted_by IS NOT NULL THEN 'accepted' WHEN i.closed_at IS NOT NULL THEN 'revoked'
                WHEN i.expires_at<=clock_timestamp() THEN 'expired' ELSE 'pending' END
    FROM public.organization_invitations i JOIN public.cloud_organizations o ON o.id=i.organization
    JOIN public.organization_memberships m ON m.organization=o.id
    WHERE o.id=$1 AND o.archived_at IS NULL AND m.principal=public.workspace_account_principal()
      AND (m.role='owner' OR (m.role='admin' AND i.role='member')) AND i.id>$2
    ORDER BY i.id LIMIT 51;
$$;

CREATE FUNCTION revoke_organization_invitation(org_id bigint, invitation_id bigint, correlation text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE caller_role text := public.lock_cloud_organization($1);
BEGIN
    IF coalesce(caller_role,'') NOT IN ('owner','admin') THEN RETURN NULL; END IF;
    UPDATE public.organization_invitations i SET closed_at=clock_timestamp()
        WHERE i.organization=$1 AND i.id=$2 AND i.closed_at IS NULL
          AND (caller_role='owner' OR i.role='member');
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES($1,public.workspace_account_principal(),$2,'organization.invitation.revoked',$3);
    RETURN true;
END;
$$;

CREATE FUNCTION accept_organization_invitation(digest bytea, recipient text, correlation text)
RETURNS TABLE (id bigint,role text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor_id bigint := public.workspace_account_principal();
DECLARE org_id bigint;
DECLARE invitation public.organization_invitations%ROWTYPE;
DECLARE issuer_role text;
BEGIN
    IF actor_id IS NULL THEN RETURN; END IF;
    SELECT i.organization INTO org_id FROM public.organization_invitations i WHERE i.token_hash=$1;
    IF NOT FOUND THEN RETURN; END IF;
    PERFORM 1 FROM public.cloud_organizations o WHERE o.id=org_id AND o.archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO invitation FROM public.organization_invitations i WHERE i.token_hash=$1 FOR UPDATE;
    IF NOT FOUND OR invitation.email<>$2 OR invitation.closed_at IS NOT NULL
       OR invitation.expires_at<=clock_timestamp() OR EXISTS (
           SELECT 1 FROM public.organization_memberships m WHERE m.organization=org_id AND m.principal=actor_id
       ) THEN RETURN; END IF;
    SELECT m.role INTO issuer_role FROM public.organization_memberships m
        WHERE m.organization=org_id AND m.principal=invitation.created_by;
    IF issuer_role IS DISTINCT FROM 'owner' AND NOT (coalesce(issuer_role,'')='admin' AND invitation.role='member') THEN RETURN; END IF;
    UPDATE public.organization_invitations i SET closed_at=clock_timestamp(),accepted_by=actor_id
        WHERE i.id=invitation.id;
    INSERT INTO public.organization_memberships(organization,principal,email,role)
        VALUES(org_id,actor_id,$2,invitation.role);
    INSERT INTO public.organization_audit(organization,actor,target,action,request_id)
        VALUES(org_id,actor_id,invitation.id,'organization.member.joined',$3);
    RETURN QUERY SELECT org_id,invitation.role;
END;
$$;

REVOKE ALL ON FUNCTION list_cloud_organizations(bigint,bigint),
    create_cloud_organization(bigint,text,text,text,text), update_cloud_organization(bigint,text,text,text),
    archive_cloud_organization(bigint,text), create_owned_workspace(bigint,bigint,text,text),
    list_organization_workspaces(bigint,bigint), list_organization_members(bigint,bigint),
    change_organization_member(bigint,bigint,text,text), invite_organization_member(bigint,bigint,bytea,text,text,text),
    list_organization_invitations(bigint,bigint), revoke_organization_invitation(bigint,bigint,text),
    accept_organization_invitation(bytea,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_cloud_organizations(bigint,bigint),
    create_cloud_organization(bigint,text,text,text,text), update_cloud_organization(bigint,text,text,text),
    archive_cloud_organization(bigint,text), create_owned_workspace(bigint,bigint,text,text),
    list_organization_workspaces(bigint,bigint), list_organization_members(bigint,bigint),
    change_organization_member(bigint,bigint,text,text), invite_organization_member(bigint,bigint,bytea,text,text,text),
    list_organization_invitations(bigint,bigint), revoke_organization_invitation(bigint,bigint,text),
    accept_organization_invitation(bytea,text,text) TO spitzli_api;
