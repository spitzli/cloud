-- Registry approval stays operator-owned. Only scope, pinned digest, public
-- settings, secret aliases, grants and dependency IDs enter the control store.
CREATE TABLE plugin_control_state (
 singleton boolean PRIMARY KEY CHECK (singleton),
 epoch bigint NOT NULL CHECK (epoch >= 0),
 installations jsonb NOT NULL CHECK (jsonb_typeof(installations)='object')
);
INSERT INTO plugin_control_state VALUES(true,0,'{}');
CREATE TABLE plugin_control_receipts (
 installation text NOT NULL,
 operation text NOT NULL CHECK (operation ~ '^[0-9a-f]{32}$'),
 fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
 issuer text NOT NULL CHECK (issuer <> ''),
 subject text NOT NULL CHECK (subject <> ''),
 request_id text NOT NULL,
 action text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease_until timestamptz NOT NULL DEFAULT clock_timestamp()+interval '60 seconds',
 revision bigint NOT NULL,
 finished_at timestamptz,
 PRIMARY KEY (installation,operation)
);
ALTER TABLE plugin_control_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_control_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON plugin_control_state,plugin_control_receipts FROM PUBLIC;

-- Resolve the trusted target from the stored binding on every admission.
CREATE FUNCTION plugin_control_scope_live(scope jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE scope->>'kind'
   WHEN 'installation' THEN scope->>'id' IS NULL
   WHEN 'organization' THEN EXISTS (SELECT FROM public.cloud_organizations WHERE id=(scope->>'id')::bigint AND archived_at IS NULL)
   WHEN 'workspace' THEN EXISTS (SELECT FROM public.organizations WHERE id=(scope->>'id')::bigint)
   WHEN 'project' THEN EXISTS (SELECT FROM public.projects WHERE id=(scope->>'id')::bigint)
   WHEN 'app' THEN EXISTS (SELECT FROM public.apps WHERE id=(scope->>'id')::bigint AND state<>3)
   ELSE false END
$$;
REVOKE ALL ON FUNCTION plugin_control_scope_live(jsonb) FROM PUBLIC;

CREATE FUNCTION read_plugin_control() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('epoch',epoch,'installations',installations,
 'unavailable',ARRAY(SELECT item.key FROM jsonb_each(installations) AS item
 WHERE NOT public.plugin_control_scope_live(item.value->'scope')))
 FROM public.plugin_control_state WHERE singleton
$$;
CREATE FUNCTION plugin_control_receipt(target text, op text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('fingerprint',fingerprint,'revision',revision,'finished',finished_at IS NOT NULL)
 FROM public.plugin_control_receipts WHERE installation=target AND operation=op
    AND issuer=current_setting('cloud.config_staff_issuer',true)
    AND subject=current_setting('cloud.config_staff_subject',true)
$$;

-- Serialize admission and lifecycle changes using the registry epoch. A
-- deployment cannot accidentally turn the same installation into another tenant.
CREATE FUNCTION apply_plugin_control(expected bigint,target text,op text,hash text,correlation text,method text,replacement jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 s public.plugin_control_state%ROWTYPE;
 prior public.plugin_control_receipts%ROWTYPE;
 old_doc jsonb;
 scope jsonb;

 rev bigint;
 actor text := current_setting('cloud.config_staff_subject');
 authority text := current_setting('cloud.config_staff_issuer');
BEGIN
 SELECT * INTO STRICT s FROM public.plugin_control_state WHERE singleton FOR UPDATE;
 old_doc:=s.installations->target;
 rev:=coalesce((old_doc->>'revision')::bigint,0);
 SELECT * INTO prior FROM public.plugin_control_receipts WHERE installation=target AND operation=op;
 IF FOUND THEN
   IF prior.fingerprint<>hash OR prior.issuer<>authority OR prior.subject<>actor THEN RETURN 'conflict'; END IF;
   IF prior.finished_at IS NOT NULL THEN RETURN 'replayed'; END IF;
   IF prior.revision<>rev OR expected<>s.epoch OR NOT public.plugin_control_scope_live(old_doc->'scope') THEN RETURN 'conflict'; END IF;
   IF method='finish' THEN
     IF prior.request_id<>correlation THEN RETURN 'conflict'; END IF;
     UPDATE public.plugin_control_receipts SET finished_at=clock_timestamp()
       WHERE installation=target AND operation=op;
     RETURN 'finished';
   END IF;
   -- An interrupted call can only be retried under the original operation ID.
   IF method<>'invoke' OR prior.lease_until>clock_timestamp() THEN RETURN 'conflict'; END IF;
   UPDATE public.plugin_control_receipts SET request_id=correlation,lease_until=clock_timestamp()+interval '60 seconds'
     WHERE installation=target AND operation=op;
   RETURN 'pending';
 END IF;
 IF method='finish' OR expected IS DISTINCT FROM s.epoch THEN RETURN 'conflict'; END IF;
 IF target !~ '^[1-9][0-9]{0,18}$' OR correlation !~ '^[0-9a-f]{32}$'
    OR method NOT IN ('install','configure','activate','disable','uninstall','bind','upgrade','invoke')
    THEN RETURN 'invalid'; END IF;
 IF method='invoke' THEN
   IF old_doc IS NULL OR old_doc->>'state'<>'active' OR replacement IS NOT NULL THEN RETURN 'invalid'; END IF;
 ELSE
   IF replacement IS NULL OR (replacement->>'revision')::bigint IS DISTINCT FROM rev+1
     OR (old_doc IS NULL) IS DISTINCT FROM (method='install')
     OR old_doc->>'state'='uninstalled'
     OR (old_doc IS NOT NULL AND (old_doc->'scope' IS DISTINCT FROM replacement->'scope'
           OR old_doc->>'plugin' IS DISTINCT FROM replacement->>'plugin')) THEN RETURN 'invalid'; END IF;
   rev:=rev+1;
 END IF;
 scope:=coalesce(replacement,old_doc)->'scope';
 IF method NOT IN ('disable','uninstall') AND NOT public.plugin_control_scope_live(scope) THEN RETURN 'invalid'; END IF;
 INSERT INTO public.plugin_control_receipts(installation,operation,fingerprint,issuer,subject,request_id,action,revision,finished_at)
 VALUES(target,op,hash,authority,actor,correlation,method,rev,CASE WHEN method<>'invoke' THEN clock_timestamp() END);
 IF method<>'invoke' THEN
   UPDATE public.plugin_control_state SET epoch=epoch+1,installations=jsonb_set(installations,ARRAY[target],replacement) WHERE singleton;
 END IF;
 RETURN 'admitted';
END $$;
REVOKE ALL ON FUNCTION read_plugin_control(),plugin_control_receipt(text,text),apply_plugin_control(bigint,text,text,text,text,text,jsonb) FROM PUBLIC;
