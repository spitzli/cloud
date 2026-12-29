-- One clock for Rust and SQL callers. Reserve an adjacent range in one
-- write, including when wall time goes backwards. Exhaustion returns NULL
-- without poisoning the caller's transaction.
CREATE FUNCTION public.reserve_cloud_ids(amount integer) RETURNS bigint
LANGUAGE sql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    WITH wall AS (SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS ms)
    UPDATE public.cloud_id_clock c SET last_ms=greatest(wall.ms,c.last_ms),
        sequence=CASE WHEN wall.ms>c.last_ms THEN amount-1 ELSE c.sequence+amount END
    FROM wall WHERE c.slot AND amount BETWEEN 1 AND 4096
      AND greatest(wall.ms,c.last_ms) BETWEEN 1767225600001 AND 1767225600000+(1::bigint<<41)-1
      AND (wall.ms>c.last_ms OR c.sequence<=4095-amount)
    RETURNING ((c.last_ms-1767225600000)<<22) | (c.sequence-amount+1)::bigint
$$;
REVOKE ALL ON FUNCTION public.reserve_cloud_ids(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reserve_cloud_ids(integer) TO spitzli_api,spitzli_worker;
REVOKE SELECT,UPDATE ON public.cloud_id_clock FROM spitzli_api,spitzli_worker;

CREATE OR REPLACE FUNCTION public.next_cloud_id() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE result bigint;
BEGIN
    result := public.reserve_cloud_ids(1);
    IF result IS NULL THEN RAISE EXCEPTION 'Cloud ID sequence exhausted' USING ERRCODE='55P03'; END IF;
    RETURN result;
END $$;
