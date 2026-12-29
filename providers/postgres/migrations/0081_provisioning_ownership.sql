-- A missing JSON path evaluates to SQL NULL and would pass an equality CHECK.
-- Require the structured foreign key and the immutable deployment spec to agree.
ALTER TABLE public.offering_revisions DROP CONSTRAINT offering_revisions_check,
    ADD CONSTRAINT deployment_matches_plan
    CHECK ((spec->'deploy'->>'plan'=plan AND (spec->>'schema')::integer=schema_version) IS TRUE);

-- The organization is historical ownership. Never derive it from a project
-- after a transfer. Lock both parent rows while admitting a live instance.
CREATE FUNCTION public.check_instance_owner() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    PERFORM 1 FROM public.projects p JOIN public.workspace_ownership w ON w.workspace=p.workspace
      WHERE p.id=NEW.project AND w.organization=NEW.organization FOR SHARE OF p,w;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Instance project belongs to another organization' USING ERRCODE='foreign_key_violation';
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_instance_owner() FROM PUBLIC;
CREATE TRIGGER check_instance_owner BEFORE INSERT OR UPDATE OF organization,project ON public.instances
    FOR EACH ROW EXECUTE FUNCTION public.check_instance_owner();

-- The onboarding receipt can refer to an instance only in its own organization.
-- This index replaces the non-unique one with the same leading columns.
DROP INDEX public.instances_organization;
CREATE UNIQUE INDEX instances_organization ON public.instances (organization,id);
ALTER TABLE public.organization_onboardings
    DROP CONSTRAINT organization_onboardings_setup_instance_fkey,
    ADD FOREIGN KEY (organization,setup_instance) REFERENCES public.instances(organization,id);

-- A plan-only installation uses a different runner protocol. One receipt may
-- have a plan job OR an instance, never both, even during concurrent writes.
ALTER TABLE public.organization_onboardings
    ADD COLUMN plan_organization bigint GENERATED ALWAYS AS
        (CASE WHEN setup_instance IS NULL THEN organization END) STORED UNIQUE;
ALTER TABLE public.saas_installations
    DROP CONSTRAINT saas_installations_organization_fkey,
    ADD FOREIGN KEY (organization) REFERENCES public.organization_onboardings(plan_organization);
