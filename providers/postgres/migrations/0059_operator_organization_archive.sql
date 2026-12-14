-- Staff are not Core principals, so organization_audit cannot record them.
CREATE TABLE operator_organization_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    organization bigint NOT NULL REFERENCES cloud_organizations,
    staff_issuer text NOT NULL CHECK (char_length(staff_issuer) BETWEEN 1 AND 2048),
    staff_subject text NOT NULL CHECK (char_length(staff_subject) BETWEEN 1 AND 256),
    action text NOT NULL CHECK (action IN ('organization.archived')),
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    revoked_memberships integer NOT NULL CHECK (revoked_memberships >= 0),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE operator_organization_audit ENABLE ROW LEVEL SECURITY;

-- Archiving an organization only drops organization-level authority. Workspace
-- memberships keep project access, so revoke them and all open invitations in
-- the same transaction. Only organizations created by onboarding qualify.
CREATE FUNCTION operator_archive_onboarded_organization(
    org_id bigint, correlation text, actor_issuer text, actor_subject text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    archived timestamptz;
    link public.identity_organization_links%ROWTYPE;
    revoked integer;
    closed integer;
    now_at timestamptz := clock_timestamp();
BEGIN
    SELECT o.archived_at INTO archived FROM public.cloud_organizations o
        WHERE o.id=$1 AND EXISTS (SELECT 1 FROM public.organization_onboardings r WHERE r.organization=o.id)
        FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    SELECT l.* INTO link FROM public.identity_organization_links l WHERE l.organization=$1 FOR UPDATE;
    IF link.state IN ('pending','unknown') THEN RETURN 'busy'; END IF;
    IF link.state='linked' THEN
        UPDATE public.identity_organization_links l
            SET state='detached',external_id=NULL,external_name=NULL,revision=l.revision+1,request_id=$2
            WHERE l.organization=$1;
        INSERT INTO public.identity_organization_link_audit
            (request_id,organization,provider_instance,issuer,staff_issuer,staff_subject,operation,outcome,external_id,finished_at)
            VALUES ($2,$1,link.provider_instance,link.issuer,$3,$4,'detach','applied',link.external_id,now_at);
    END IF;
    UPDATE public.workspace_memberships m SET revoked_at=now_at
        FROM public.workspace_ownership w
        WHERE w.organization=$1 AND m.workspace=w.workspace AND m.revoked_at IS NULL;
    GET DIAGNOSTICS revoked = ROW_COUNT;
    UPDATE public.workspace_invitations i SET revoked_at=now_at
        FROM public.workspace_ownership w
        WHERE w.organization=$1 AND i.workspace=w.workspace AND i.revoked_at IS NULL AND i.accepted_at IS NULL;
    GET DIAGNOSTICS closed = ROW_COUNT;
    UPDATE public.organization_invitations i SET closed_at=now_at
        WHERE i.organization=$1 AND i.closed_at IS NULL;
    closed := closed + (CASE WHEN FOUND THEN 1 ELSE 0 END);
    IF archived IS NULL OR revoked > 0 OR closed > 0 OR link.state='linked' THEN
        UPDATE public.cloud_organizations SET archived_at=coalesce(archived_at,now_at) WHERE id=$1;
        INSERT INTO public.operator_organization_audit
            (organization,staff_issuer,staff_subject,action,request_id,revoked_memberships)
            VALUES ($1,$3,$4,'organization.archived',$2,revoked);
    END IF;
    RETURN 'archived';
END;
$$;

REVOKE ALL ON FUNCTION operator_archive_onboarded_organization(bigint,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operator_archive_onboarded_organization(bigint,text,text,text) TO spitzli_api;
