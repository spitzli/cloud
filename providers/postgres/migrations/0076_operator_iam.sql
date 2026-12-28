-- One operator installation per Core database, just like billing and viewer grants.
-- Neither runtime login roles nor customers get direct table access.
CREATE TABLE operator_iam_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  installation text NOT NULL CHECK (installation ~ '^[1-9][0-9]{0,18}$'),
  issuer text NOT NULL, home jsonb NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  document jsonb NOT NULL CHECK (jsonb_typeof(document)='object')
);
CREATE TABLE operator_iam_log (
  revision bigint PRIMARY KEY, actor text NOT NULL, operation text NOT NULL,
  request_id text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE operator_iam_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_iam_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON operator_iam_state,operator_iam_log FROM PUBLIC;

CREATE FUNCTION read_operator_iam() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT to_jsonb(s) FROM public.operator_iam_state s WHERE singleton
$$;

CREATE FUNCTION change_operator_iam(target text,provider text,staff_home jsonb,expected bigint,
  policy jsonb,viewers text[],actor text,operation text,correlation text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF expected=0 THEN
   IF operation IS DISTINCT FROM 'bootstrap' THEN RETURN false; END IF;
   INSERT INTO public.operator_iam_state(installation,issuer,home,revision,document)
     VALUES(target,provider,staff_home,1,policy) ON CONFLICT DO NOTHING;
 ELSE
   UPDATE public.operator_iam_state SET document=policy,revision=revision+1
   WHERE singleton AND installation=target AND issuer=provider AND home=staff_home AND revision=expected;
 END IF;
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO public.operator_iam_log(revision,actor,operation,request_id)
   VALUES(expected+1,actor,operation,correlation);
 PERFORM public.operator_revoke_unlisted_viewer_grants(provider,viewers,correlation);
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION read_operator_iam(),change_operator_iam(text,text,jsonb,bigint,jsonb,text[],text,text,text) FROM PUBLIC;
