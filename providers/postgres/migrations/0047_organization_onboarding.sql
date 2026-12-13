CREATE TABLE organization_onboardings (
    principal bigint PRIMARY KEY REFERENCES principals,
    operation_key text NOT NULL CHECK (operation_key ~ '^[A-Za-z0-9_-]{16,128}$'),
    input_hash bytea NOT NULL CHECK (octet_length(input_hash)=32),
    organization bigint NOT NULL UNIQUE REFERENCES cloud_organizations,
    workspace bigint NOT NULL UNIQUE REFERENCES organizations,
    project bigint NOT NULL UNIQUE REFERENCES projects
);

CREATE TABLE workspace_ownership_policy (
    singleton boolean PRIMARY KEY CHECK (singleton),
    organization_only boolean NOT NULL
);
INSERT INTO workspace_ownership_policy VALUES (true, false);

CREATE FUNCTION verify_workspace_ownership_policy(require_organization boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE enabled boolean;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy;
    IF enabled OR NOT require_organization THEN RETURN enabled = require_organization; END IF;
    LOCK TABLE public.organizations IN SHARE ROW EXCLUSIVE MODE;
    LOCK TABLE public.workspace_ownership IN SHARE ROW EXCLUSIVE MODE;
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR UPDATE;
    IF enabled THEN RETURN true; END IF;
    IF EXISTS (
        SELECT 1 FROM public.organizations w
        LEFT JOIN public.workspace_ownership o ON o.workspace=w.id
        WHERE o.organization IS NULL
    ) OR EXISTS (SELECT 1 FROM public.personal_workspaces)
    THEN RETURN false; END IF;
    UPDATE public.workspace_ownership_policy SET organization_only=true;
    RETURN true;
END
$$;

CREATE FUNCTION enforce_workspace_ownership_policy() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE enabled boolean;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR SHARE;
    IF enabled THEN RAISE EXCEPTION 'organization-only workspace ownership' USING ERRCODE='23514'; END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER enforce_workspace_ownership_policy
BEFORE INSERT OR UPDATE OF account ON workspace_ownership
FOR EACH ROW WHEN (NEW.account IS NOT NULL) EXECUTE FUNCTION enforce_workspace_ownership_policy();

CREATE FUNCTION check_workspace_parent() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    enabled boolean;
    target bigint;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR SHARE;
    IF NOT enabled THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'organizations' THEN
        target := NEW.id;
    ELSE
        target := OLD.workspace;
    END IF;
    IF EXISTS (SELECT 1 FROM public.organizations WHERE id=target)
       AND NOT EXISTS (SELECT 1 FROM public.workspace_ownership WHERE workspace=target AND organization IS NOT NULL)
    THEN RAISE EXCEPTION 'organization-owned workspace required' USING ERRCODE='23514'; END IF;
    RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER new_workspace_parent
AFTER INSERT ON organizations DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_workspace_parent();
CREATE CONSTRAINT TRIGGER removed_workspace_parent
AFTER DELETE OR UPDATE OF workspace ON workspace_ownership DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_workspace_parent();

CREATE FUNCTION onboard_organization(
    candidate_principal bigint, candidate_org bigint, candidate_workspace bigint,
    candidate_project bigint, operation_key text, input_hash bytea, org_name text,
    org_slug text, workspace_name text, project_name text, owner_email text, correlation text
) RETURNS TABLE (status integer, organization_id bigint, workspace_id bigint, project_id bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    identity_issuer text := current_setting('cloud.issuer', true);
    identity_subject text := current_setting('cloud.subject', true);
    actor_id bigint;
    actor_kind text;
    receipt public.organization_onboardings%ROWTYPE;
BEGIN
    IF NOT (SELECT organization_only FROM public.workspace_ownership_policy WHERE singleton)
       OR coalesce(identity_issuer, '') = ''
       OR coalesce(length(identity_subject), 0) NOT BETWEEN 1 AND 256
    THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(3940505264);
    SELECT p.id, p.kind INTO actor_id, actor_kind
      FROM public.identities i JOIN public.principals p ON p.id=i.principal
      WHERE i.issuer=identity_issuer AND i.subject=identity_subject;
    IF actor_id IS NULL THEN
        actor_id := candidate_principal;
        INSERT INTO public.principals (id,kind) VALUES (actor_id,'user');
        INSERT INTO public.identities (issuer,subject,principal) VALUES (identity_issuer,identity_subject,actor_id);
    ELSIF actor_kind <> 'user' THEN
        RETURN;
    END IF;
    PERFORM set_config('cloud.principal', actor_id::text, true);
    SELECT * INTO receipt FROM public.organization_onboardings WHERE principal=actor_id;
    IF FOUND THEN
        IF receipt.operation_key <> $5 OR receipt.input_hash <> $6 THEN
            RETURN QUERY SELECT 0, NULL::bigint, NULL::bigint, NULL::bigint;
        ELSIF EXISTS (
            SELECT 1 FROM public.organization_memberships m
            JOIN public.cloud_organizations o ON o.id=m.organization
            JOIN public.workspace_ownership w ON w.organization=o.id
            JOIN public.projects p ON p.organization=w.workspace
            WHERE m.principal=actor_id AND m.organization=receipt.organization AND o.archived_at IS NULL
              AND w.workspace=receipt.workspace AND p.id=receipt.project
              AND EXISTS (SELECT 1 FROM public.workspace_memberships a
                WHERE a.workspace=w.workspace AND a.principal=actor_id AND a.revoked_at IS NULL)
        ) THEN
            RETURN QUERY SELECT 2, receipt.organization, receipt.workspace, receipt.project;
        ELSE
            RETURN QUERY SELECT -2, NULL::bigint, NULL::bigint, NULL::bigint;
        END IF;
        RETURN;
    END IF;

    IF public.create_cloud_organization(candidate_org, org_name, org_slug, owner_email, correlation) IS DISTINCT FROM 1 THEN
        RETURN QUERY SELECT -1, NULL::bigint, NULL::bigint, NULL::bigint;
        RETURN;
    END IF;
    IF public.create_owned_workspace(candidate_org, candidate_workspace, workspace_name, correlation) IS NULL THEN
        RAISE EXCEPTION 'organization onboarding workspace failed';
    END IF;
    IF public.create_workspace_project(candidate_workspace, candidate_project, project_name, correlation) IS NULL THEN
        RAISE EXCEPTION 'organization onboarding project failed';
    END IF;
    INSERT INTO public.organization_onboardings VALUES
        (actor_id, $5, $6, candidate_org, candidate_workspace, candidate_project);
    RETURN QUERY SELECT 1, candidate_org, candidate_workspace, candidate_project;
END
$$;

REVOKE ALL ON FUNCTION verify_workspace_ownership_policy(boolean), enforce_workspace_ownership_policy(), check_workspace_parent() FROM PUBLIC;
REVOKE ALL ON FUNCTION onboard_organization(bigint,bigint,bigint,bigint,text,bytea,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION verify_workspace_ownership_policy(boolean),
    onboard_organization(bigint,bigint,bigint,bigint,text,bytea,text,text,text,text,text,text)
    TO spitzli_api;
