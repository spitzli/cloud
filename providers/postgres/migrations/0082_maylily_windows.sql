-- Slot zero belongs to historical IDs. A grant is a disjoint interval of
-- timestamps, not a lock that can be lost when a connection disappears.
CREATE TABLE public.maylily_slots (
    slot integer PRIMARY KEY CHECK (slot BETWEEN 1 AND 1023),
    end_ms bigint NOT NULL CHECK (end_ms BETWEEN 0 AND 3966248855552)
);
INSERT INTO public.maylily_slots SELECT n,0 FROM generate_series(1,1023) n;
REVOKE ALL ON public.maylily_slots FROM PUBLIC;

CREATE FUNCTION public.claim_maylily_window()
RETURNS TABLE(slot integer, start_ms bigint, end_ms bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    now_ms bigint := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
BEGIN
    IF now_ms NOT BETWEEN 1767225600000 AND 3966248825552 THEN
        RAISE EXCEPTION 'Time outside Maylily epoch' USING ERRCODE='22003';
    END IF;
    RETURN QUERY
        WITH available AS (
            SELECT s.slot FROM public.maylily_slots s
            WHERE s.end_ms <= now_ms ORDER BY s.end_ms,s.slot
            LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE public.maylily_slots s SET end_ms=now_ms+30000
        FROM available a WHERE s.slot=a.slot
        RETURNING s.slot,now_ms,s.end_ms;
END $$;
REVOKE ALL ON FUNCTION public.claim_maylily_window() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_maylily_window() TO spitzli_api,spitzli_worker;

-- Onboarding traverses an AFTER INSERT trigger. Consume the one candidate
-- supplied by the API in this transaction. Never allocate in the trigger.
CREATE OR REPLACE FUNCTION public.next_cloud_id() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE candidate bigint := nullif(current_setting('cloud.candidate_id',true),'')::bigint;
BEGIN
    PERFORM set_config('cloud.candidate_id','',true);
    IF candidate IS NULL OR candidate <= 0 OR ((candidate >> 12) & 1023) = 0 THEN
        RAISE EXCEPTION 'Missing or invalid local Maylily ID' USING ERRCODE='22023';
    END IF;
    RETURN candidate;
END $$;
DROP FUNCTION public.reserve_cloud_ids(integer);
DROP TABLE public.cloud_id_clock;
