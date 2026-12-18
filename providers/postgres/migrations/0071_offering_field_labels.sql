-- Keep the existing customer allowlist and function grants. A label is
-- optional, and older specifications retain their original JSON shape.
CREATE OR REPLACE FUNCTION public.customer_offering_spec(spec jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
    SELECT jsonb_build_object('schema',$1->'schema',
        'fields',coalesce((SELECT jsonb_agg(
            jsonb_build_object('id',f->'id','type',f->'type','secret',f->'secret',
                'edit',f->'edit','reveal',f->'reveal')
            || jsonb_strip_nulls(jsonb_build_object('label',f->'label')) ORDER BY n)
            FROM jsonb_array_elements($1->'fields') WITH ORDINALITY x(f,n)),'[]'),
        'generated',coalesce((SELECT jsonb_agg(
            jsonb_build_object('id',g->'id','reveal',g->'reveal')
            || jsonb_strip_nulls(jsonb_build_object('label',g->'label')) ORDER BY n)
            FROM jsonb_array_elements($1->'generated') WITH ORDINALITY x(g,n)),'[]'),
        'tools',coalesce((SELECT jsonb_agg(jsonb_build_object('id',t->'id') ORDER BY n)
            FROM jsonb_array_elements($1->'tools') WITH ORDINALITY x(t,n)),'[]'),
        'branding',coalesce($1->'branding','{}'));
$$;
