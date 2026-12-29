BEGIN;
DO $$ BEGIN
    ASSERT (SELECT count(*) FROM cloud_queue_metrics())=9;
    ASSERT NOT EXISTS (SELECT FROM cloud_queue_metrics() WHERE oldest_waiting_seconds IS NULL);
    ASSERT NOT has_table_privilege('spitzli_api','cloud_id_clock','UPDATE');
    ASSERT NOT has_function_privilege('spitzli_api','cloud_queue_metrics()','EXECUTE');
    ASSERT reserve_cloud_ids(0) IS NULL AND reserve_cloud_ids(4097) IS NULL;
    UPDATE cloud_id_clock SET last_ms=floor(extract(epoch FROM clock_timestamp())*1000)+60000,sequence=4090;
    ASSERT (reserve_cloud_ids(2) & 4095)=4091;
    ASSERT (next_cloud_id() & 4095)=4093;
    ASSERT reserve_cloud_ids(3) IS NULL;
    ASSERT (reserve_cloud_ids(2) & 4095)=4094;
    ASSERT reserve_cloud_ids(1) IS NULL;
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
