CREATE TABLE reconciliation_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    time timestamptz NOT NULL DEFAULT clock_timestamp(),
    project bigint NOT NULL,
    operation bigint NOT NULL,
    generation bigint NOT NULL,
    operator name NOT NULL DEFAULT session_user,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 512),
    FOREIGN KEY (project, operation) REFERENCES operations
);

CREATE FUNCTION reconcile_unknown_operation(
    project_id bigint, operation_id bigint, expected_generation bigint, explanation text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE receipt bigint;
BEGIN
    IF explanation IS NULL OR char_length(btrim(explanation)) NOT BETWEEN 1 AND 512 THEN
        RAISE EXCEPTION 'reason must be 1–512 characters';
    END IF;
    PERFORM id FROM public.projects WHERE id=project_id FOR UPDATE;
    UPDATE public.operations o SET due=least(o.due, clock_timestamp())
    FROM public.apps a
    WHERE o.project=project_id AND o.id=operation_id AND o.generation=expected_generation
      AND (a.project,a.id)=(o.project,o.app) AND a.generation=expected_generation
      AND o.state=5 AND (o.lease_until IS NULL OR o.lease_until<=clock_timestamp());
    IF NOT FOUND THEN
        RAISE EXCEPTION 'operation is not eligible for reconciliation at this generation';
    END IF;
    INSERT INTO public.reconciliation_audit (project,operation,generation,reason)
    VALUES (project_id,operation_id,expected_generation,btrim(explanation)) RETURNING id INTO receipt;
    RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION reconcile_unknown_operation(bigint,bigint,bigint,text) FROM PUBLIC;
