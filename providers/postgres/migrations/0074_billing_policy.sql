-- Core owns the installation grant and the maximum limits. Provider secrets
-- never enter this table. Empty policy keeps billing disabled.
CREATE TABLE billing_policy_history (
 revision bigint PRIMARY KEY CHECK (revision > 0),
 policy jsonb NOT NULL CHECK (jsonb_typeof(policy)='object'),
 issuer text NOT NULL CHECK (issuer <> ''),
 subject text NOT NULL CHECK (subject <> ''),
 request_id text NOT NULL UNIQUE CHECK (request_id ~ '^[0-9a-f]{32}$'),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE billing_policy_history ENABLE ROW LEVEL SECURITY;
-- Each policy receives its own immutable index of project app grants.
-- A project may have only one app grant in a revision. The index deliberately
-- does not reference projects: a policy can precede provisioning.
CREATE TABLE billing_project_grants (
 policy_revision bigint NOT NULL REFERENCES billing_policy_history(revision),
 project_id bigint NOT NULL CHECK (project_id > 0),
 installation_id text NOT NULL,
 subscription text NOT NULL,
 binding jsonb NOT NULL,
 PRIMARY KEY (policy_revision,project_id),
 UNIQUE (policy_revision,subscription)
);
CREATE TABLE billing_app_decisions (
 installation_id text NOT NULL,
 subscription text NOT NULL,
 policy_revision bigint NOT NULL,
 billing_revision bigint NOT NULL CHECK (billing_revision >= 0),
 app_limit integer NOT NULL CHECK (app_limit >= 0),
 valid_until timestamptz NOT NULL,
 PRIMARY KEY (installation_id,subscription),
 FOREIGN KEY (policy_revision,subscription)
   REFERENCES billing_project_grants(policy_revision,subscription)
);
ALTER TABLE billing_project_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_app_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON billing_policy_history,billing_project_grants,billing_app_decisions FROM PUBLIC;

CREATE FUNCTION read_billing_policy() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((SELECT jsonb_build_object('revision',revision,'policy',policy)
   FROM public.billing_policy_history ORDER BY revision DESC LIMIT 1),
   '{"revision":0,"policy":null}'::jsonb)
$$;
CREATE FUNCTION change_billing_policy(expected bigint, settings jsonb, correlation text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE current_revision bigint;
BEGIN
 LOCK TABLE public.billing_policy_history IN SHARE ROW EXCLUSIVE MODE;
 SELECT coalesce(max(revision),0) INTO current_revision FROM public.billing_policy_history;
 IF expected IS DISTINCT FROM current_revision THEN RETURN NULL; END IF;
 INSERT INTO public.billing_policy_history(revision,policy,issuer,subject,request_id)
 VALUES(current_revision+1,settings,current_setting('cloud.config_staff_issuer'),
        current_setting('cloud.config_staff_subject'),correlation);
 INSERT INTO public.billing_project_grants(policy_revision,project_id,installation_id,subscription,binding)
 SELECT current_revision+1,(item->>'scope_id')::bigint,settings->>'installation_id',item->>'subscription',item
 FROM jsonb_array_elements(settings->'grants') AS grants(item)
 WHERE item->>'scope'='project' AND (item->'limits') ? 'apps';
 RETURN public.read_billing_policy();
END $$;
REVOKE ALL ON FUNCTION read_billing_policy(),change_billing_policy(bigint,jsonb,text) FROM PUBLIC;

-- Only the trusted configuration role stores a decision after Core has
-- checked the authoritative billing evidence. A negative decision replaces
-- any previously valid allowance, even before its previous expiry.
CREATE FUNCTION persist_billing_decision(
 expected bigint, evidence bigint, subscription_id text, decision jsonb
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 pinned public.billing_project_grants%ROWTYPE;
 cap integer := 0;
 deadline timestamptz := clock_timestamp();
BEGIN
 IF evidence IS NULL OR evidence < 0 OR subscription_id IS NULL
    OR decision->>'subscription' IS DISTINCT FROM subscription_id
    OR jsonb_typeof(decision->'granted') IS DISTINCT FROM 'boolean'
 THEN RETURN false; END IF;

 -- Serialize with policy replacement. Recheck the latest revision after
 -- taking the lock so an in-flight reply cannot restore a retired grant.
 LOCK TABLE public.billing_policy_history IN SHARE MODE;
 SELECT g.* INTO pinned
 FROM public.billing_project_grants g
 JOIN public.billing_policy_history p ON p.revision=g.policy_revision
 WHERE g.subscription=subscription_id AND p.revision=expected
   AND p.revision=(SELECT max(revision) FROM public.billing_policy_history)
   AND p.policy->'enabled'='true'::jsonb;
 IF NOT FOUND THEN RETURN false; END IF;

 IF decision->'granted'='true'::jsonb THEN
   IF NOT (decision @> (pinned.binding - 'limits'))
      OR jsonb_typeof(decision->'valid_until') IS DISTINCT FROM 'number'
      OR decision->>'valid_until' !~ '^[0-9]{1,20}$'
   THEN RETURN false; END IF;
   deadline := to_timestamp(least(
       extract(epoch FROM clock_timestamp()) + 120,
       (decision->>'valid_until')::numeric
   )::double precision);
   -- Missing or malformed app evidence has no capacity. Clamp independently
   -- to the operator's policy and to the range of projects.reserved.
   IF jsonb_typeof(decision#>'{limits,apps}')='number'
      AND decision#>>'{limits,apps}' ~ '^[0-9]{1,20}$'
      AND jsonb_typeof(pinned.binding#>'{limits,apps}')='number'
      AND pinned.binding#>>'{limits,apps}' ~ '^[0-9]{1,20}$'
   THEN
     cap := least(2147483647,(decision#>>'{limits,apps}')::numeric,
                  (pinned.binding#>>'{limits,apps}')::numeric)::integer;
   END IF;
 END IF;

 INSERT INTO public.billing_app_decisions AS prior
    (installation_id,subscription,policy_revision,billing_revision,app_limit,valid_until)
 VALUES (pinned.installation_id,subscription_id,expected,evidence,cap,deadline)
 ON CONFLICT (installation_id,subscription) DO UPDATE SET
   policy_revision=excluded.policy_revision, billing_revision=excluded.billing_revision,
   app_limit=excluded.app_limit, valid_until=excluded.valid_until
 WHERE prior.billing_revision <= excluded.billing_revision
   AND prior.policy_revision <= excluded.policy_revision;
 RETURN FOUND;
END $$;

-- Existing UPDATE ... WHERE reserved < quota remains authoritative. Skipping
-- an increase gives the existing application path a zero row count. Never
-- block a release or reduce reservations for already running applications.
CREATE FUNCTION enforce_billing_app_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 pinned public.billing_project_grants%ROWTYPE;
 cached public.billing_app_decisions%ROWTYPE;
BEGIN
 LOCK TABLE public.billing_policy_history IN SHARE MODE;
 SELECT g.* INTO pinned
 FROM public.billing_project_grants g
 JOIN public.billing_policy_history p ON p.revision=g.policy_revision
 WHERE g.project_id=NEW.id
   AND p.revision=(SELECT max(revision) FROM public.billing_policy_history)
   AND p.policy->'enabled'='true'::jsonb;
 IF NOT FOUND THEN RETURN NEW; END IF;

 SELECT * INTO cached FROM public.billing_app_decisions
 WHERE installation_id=pinned.installation_id AND subscription=pinned.subscription
   AND policy_revision=pinned.policy_revision FOR SHARE;
 IF NOT FOUND OR cached.valid_until <= clock_timestamp()
    OR NEW.reserved > cached.app_limit THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER billing_app_limit BEFORE UPDATE OF reserved ON projects
 FOR EACH ROW WHEN (NEW.reserved > OLD.reserved) EXECUTE FUNCTION enforce_billing_app_limit();

REVOKE ALL ON FUNCTION persist_billing_decision(bigint,bigint,text,jsonb),
 enforce_billing_app_limit() FROM PUBLIC;
