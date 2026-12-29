BEGIN;
DO $$ BEGIN
    ASSERT (SELECT count(*) FROM cloud_queue_metrics())=9;
    ASSERT NOT EXISTS (SELECT FROM cloud_queue_metrics() WHERE oldest_waiting_seconds IS NULL);
    ASSERT to_regclass('public.cloud_id_clock') IS NULL;
    ASSERT to_regprocedure('public.reserve_cloud_ids(integer)') IS NULL;
    ASSERT NOT has_table_privilege('spitzli_api','maylily_slots','UPDATE');
    ASSERT NOT has_function_privilege('spitzli_api','cloud_queue_metrics()','EXECUTE');
    ASSERT NOT has_function_privilege('spitzli_api','next_cloud_id()','EXECUTE');
    ASSERT NOT has_function_privilege('spitzli_reveal','claim_maylily_window()','EXECUTE');
    ASSERT has_function_privilege('spitzli_worker','claim_maylily_window()','EXECUTE');
    ASSERT (SELECT slot>0 AND end_ms-start_ms=30000 FROM claim_maylily_window());
    PERFORM set_config('cloud.candidate_id','4097',true);
    ASSERT next_cloud_id()=4097;
    BEGIN
        PERFORM next_cloud_id();
        RAISE EXCEPTION 'reused a consumed ID';
    EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
    PERFORM set_config('cloud.candidate_id','4194304',true);
    BEGIN
        PERFORM next_cloud_id();
        RAISE EXCEPTION 'accepted legacy generator';
    EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
END $$;
INSERT INTO mail_delivery(id,caller,idempotency_key,fingerprint,key_id,payload,state,lease_until)
  VALUES (repeat('f',32),'fixture','one',sha256('one'::bytea),'key','data','sending',now()-interval '1 minute');
INSERT INTO plugin_event_outbox(operation,project,app) VALUES (10,20,30);
INSERT INTO plugin_queue_messages(message_id,topic,payload,payload_digest)
  VALUES ('a','t','msg',sha256('msg'::bytea)),('b','t',NULL,sha256('done'::bytea));
DO $$ BEGIN
    ASSERT (SELECT unknown=1 AND leased=0 FROM cloud_queue_metrics() WHERE queue='mail');
    ASSERT (SELECT waiting=1 FROM cloud_queue_metrics() WHERE queue='plugin_outbox');
    ASSERT (SELECT waiting=1 FROM cloud_queue_metrics() WHERE queue='plugin_queue');
END $$;
ROLLBACK;

-- SQL procedures consume the caller's local candidate. Make the older
-- invitation numerically larger to verify time-based keyset pagination.
BEGIN;
SET LOCAL cloud.config_staff_issuer = 'https://staff.example.test';
SET LOCAL cloud.config_staff_subject = 'operator';
DO $$
DECLARE page jsonb;
BEGIN
    PERFORM set_config('cloud.candidate_id','4098',true);
    ASSERT operator_create_offering('maylily-test','Test','catalog',false,md5('offer'))=4098;
    PERFORM set_config('cloud.candidate_id','8193',true);
    ASSERT (SELECT invitation_id FROM operator_begin_customer_invitation(
        md5('first'),'First','first-test','owner@first.test','First','Owner','test','https://id.example',
        md5('first'), 'staff','tester'))=8193;
    PERFORM set_config('cloud.candidate_id','4099',true);
    ASSERT (SELECT invitation_id FROM operator_begin_customer_invitation(
        md5('second'),'Second','second-test','owner@second.test','Second','Owner','test','https://id.example',
        md5('second'), 'staff','tester'))=4099;
    UPDATE customer_invitations SET created_at=created_at-interval '1 minute' WHERE id=8193;
    page := operator_list_customer_invitations(NULL,md5('page'));
    ASSERT page->'items'->0->>'id'='4099';
    page := operator_list_customer_invitations(4099,md5('next'));
    ASSERT page->'items'->0->>'id'='8193';
END $$;
ROLLBACK;
