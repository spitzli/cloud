-- Migration 77 renamed organizations to workspaces. The trigger stayed on
-- the same relation, but the old name in its function no longer matched.
-- Only the INSERT trigger is on workspaces. The other trigger watches
-- workspace_ownership for a removed or reassigned parent.
CREATE OR REPLACE FUNCTION public.check_workspace_parent()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
    enabled boolean;
    target bigint;
BEGIN
    SELECT organization_only INTO STRICT enabled FROM public.workspace_ownership_policy FOR SHARE;
    IF NOT enabled THEN RETURN NULL; END IF;
    IF TG_OP = 'INSERT' THEN
        target := NEW.id;
    ELSE
        target := OLD.workspace;
    END IF;
    IF EXISTS (SELECT 1 FROM public.workspaces WHERE id=target)
       AND NOT EXISTS (SELECT 1 FROM public.workspace_ownership WHERE workspace=target AND organization IS NOT NULL)
    THEN RAISE EXCEPTION 'organization-owned workspace required' USING ERRCODE='23514'; END IF;
    RETURN NULL;
END
$function$;
