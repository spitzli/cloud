CREATE TABLE extension_configuration (
    action text NOT NULL,
    manifest_sha256 text NOT NULL,
    instance text NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    configuration jsonb NOT NULL CHECK (
        jsonb_typeof(configuration)='object' AND octet_length(configuration::text)<=8192
    ),
    PRIMARY KEY (action,manifest_sha256,instance),
    FOREIGN KEY (action,manifest_sha256) REFERENCES extension_revisions,
    FOREIGN KEY (action,instance) REFERENCES extension_providers ON DELETE CASCADE
);

CREATE TABLE extension_configuration_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    action text NOT NULL,
    manifest_sha256 text NOT NULL,
    instance text NOT NULL,
    revision bigint NOT NULL,
    database_operator name NOT NULL DEFAULT session_user,
    request_id text NOT NULL CHECK (request_id ~ '^[0-9a-f]{32}$'),
    at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION read_extension_configuration(
    requested_action text, manifest text, provider_instance text
) RETURNS TABLE(revision bigint, configuration jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce(c.revision,0),coalesce(c.configuration,'{}'::jsonb)
    FROM public.extension_revisions r
    JOIN public.extension_providers p ON p.action=r.action AND p.instance=$3
    LEFT JOIN public.extension_configuration c
      ON (c.action,c.manifest_sha256,c.instance)=(r.action,r.manifest_sha256,p.instance)
    WHERE (r.action,r.manifest_sha256)=($1,$2) AND r.approved
$$;
REVOKE ALL ON FUNCTION read_extension_configuration(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_extension_configuration(text,text,text) TO spitzli_api;

CREATE FUNCTION save_extension_configuration(
    requested_action text, manifest text, provider_instance text,
    expected bigint, proposed jsonb, correlation text
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE next_revision bigint;
BEGIN
    PERFORM 1 FROM public.extension_revisions r
    WHERE (r.action,r.manifest_sha256)=($1,$2) AND r.approved FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    PERFORM 1 FROM public.extension_providers p WHERE (p.action,p.instance)=($1,$3) FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF expected = 0 THEN
        INSERT INTO public.extension_configuration (action,manifest_sha256,instance,revision,configuration)
        VALUES ($1,$2,$3,1,proposed) ON CONFLICT DO NOTHING
        RETURNING revision INTO next_revision;
    ELSE
        UPDATE public.extension_configuration c SET configuration=proposed,revision=c.revision+1
        WHERE (c.action,c.manifest_sha256,c.instance,c.revision)=($1,$2,$3,expected)
        RETURNING revision INTO next_revision;
    END IF;
    IF next_revision IS NULL THEN RETURN NULL; END IF;
    INSERT INTO public.extension_configuration_audit (action,manifest_sha256,instance,revision,request_id)
    VALUES ($1,$2,$3,next_revision,$6);
    RETURN next_revision;
END;
$$;
REVOKE ALL ON FUNCTION save_extension_configuration(text,text,text,bigint,jsonb,text) FROM PUBLIC;
