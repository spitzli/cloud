"""Private operator exercise for the scoped runtime. Use with plugin_runtime_fixture."""
import hashlib
import hmac
import json
import secrets
import time


def exercise(call, id, revision, secret):
    """Call the approved example.alpha installation on project 42."""
    if isinstance(secret, str):
        secret = secret.encode()
    def invoke(action, data=None, *, status=200, operation=None):
        response = call(id, "invoke", {
            "revision":revision, "operationId":operation or secrets.token_hex(16),
            "action":action, "input":{} if data is None else data,
        }, status=status)
        if status == 200:
            assert response["revision"] == revision
            return response["result"]

    nonce = secrets.token_hex(8)
    key = "receipt-" + nonce
    attempt = secrets.token_hex(16)
    record = {"key":key, "value":{"name":"operator fixture"}, "expected_revision":0}
    created = invoke("data.put", record, operation=attempt)
    assert created["revision"] == 1
    assert invoke("data.put", record, operation=attempt) == {"replayed": True}
    invoke("data.put", dict(record, value={"name":"stale"}), status=409)
    assert invoke("data.get", {"key":key})["value"] == record["value"]
    assert key in {row["key"] for row in invoke("data.list")["items"]}
    assert key in {row["key"] for row in invoke("data.export")["items"]}
    invoke("data.archive", {"key":key,"expected_revision":1})
    assert invoke("data.get", {"key":key})["archived"]

    job = {"id":"job-"+nonce, "kind":"report", "payload":{"test":1},
           "due_at":int(time.time())+3600}
    assert invoke("jobs.enqueue",job)["id"] == job["id"]
    job_id = {"id":job["id"]}
    pending = invoke("jobs.status",job_id)
    assert pending["state"] == "pending" and "payload" not in pending
    invoke("jobs.cancel",job_id)
    assert invoke("jobs.status",job_id)["state"] == "cancelled"
    assert job["id"] in {row["id"] for row in invoke("jobs.list")["items"]}
    assert not invoke("jobs.dead_letters")["items"]
    invoke("jobs.retry",job_id,status=409)

    schedule = {"id":"daily-"+nonce, "kind":"report", "expected_revision":0,
                "payload":{"test":2}, "first_at":0, "interval_seconds":86400}
    assert invoke("jobs.schedule",schedule)["revision"] == 1
    # The host may have already ticked before this explicit invocation.
    invoke("jobs.tick")
    assert not invoke("jobs.tick")["created"]
    assert any(v["active"] and v["id"]==schedule["id"] for v in invoke("jobs.schedules")["items"])
    invoke("jobs.unschedule", {"id":schedule["id"], "expected_revision":1})

    def sign(body, endpoint="events", project=42, offset=0):
        at = int(time.time())+offset
        prefix = f"{at}\nexample.alpha\n{project}\n{endpoint}\n".encode()
        digest = hmac.new(secret, prefix+body, hashlib.sha256).hexdigest()
        return f"t={at},v1={digest}"

    event = {"id":"evt_"+nonce,"payload":{"state":"received"}}
    body = json.dumps(event).encode()
    before = invoke("runtime.diagnostics")
    for signature in (sign(body,project=43),sign(body,endpoint="other"),sign(body,offset=-310)):
        call.hook(id,"events",body,signature,status=403)
    for _ in range(2):
        call.hook(id,"events",body,sign(body),status=204)
    changed = json.dumps(dict(event,payload={"state":"changed"})).encode()
    call.hook(id,"events",changed,sign(changed),status=409)
    after = invoke("runtime.diagnostics")
    assert after["webhooks"] == before["webhooks"] + 1
    assert after["pending"] == before["pending"] + 1
    print("Runtime record, job, schedule and signed webhook integration passed.")
