"""Private operator exercise. No credentials, URLs or databases from the caller."""
import hashlib
import ssl
from concurrent.futures import ThreadPoolExecutor
import json
import os
import secrets
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager, ExitStack
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import build_opener, ProxyHandler, Request

from plugin_runtime_fixture import _postgres, runtime_fixture, ROOT, SERVER
from plugin_runtime_gateway import exercise

ENV = {key:os.environ[key] for key in ("PATH","HOME","TMPDIR","LANG","XDG_CACHE_HOME") if key in os.environ}
LOCAL=build_opener(ProxyHandler({}))
ISSUER = """
import {startIssuer} from "./tests/issuer.ts";
const issuer = startIssuer();
const audience = "sandbox-staff";
const client_id = "sandbox-staff-client";
const subject = "staff-fixture";
const staff = (sub) => issuer.userInfoToken(sub, audience, {azp: client_id}, {
  email_verified: true, "urn:zitadel:iam:user:resourceowner:id": "staff",
});
const step = (age) => issuer.token(subject, client_id, undefined, 300, {
  azp: client_id, auth_time: Math.floor(Date.now()/1000)-age, amr:["pwd","mfa"],
});
console.log(JSON.stringify({
  identity: { issuer: issuer.origin, audience, client_id, subjects: [subject],
    userinfo_url: issuer.origin + "/userinfo",
    required_userinfo_claim: {name:"urn:zitadel:iam:user:resourceowner:id",value:"staff"} },
  staff:staff(subject), other:staff("not-on-list"), fresh:step(10), stale:step(800),
}));
"""


@contextmanager
def process(args,env,**kwargs):
    child=subprocess.Popen(args,cwd=ROOT,env={**ENV,**env},**kwargs)
    try: yield child
    finally:
        child.terminate()
        try: child.wait(timeout=8)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()

def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        return f"127.0.0.1:{sock.getsockname()[1]}"

def start(url,proc):
    for _ in range(120):
        if proc.poll() is not None: raise RuntimeError("local fixture exited")
        try:
            with LOCAL.open(url,timeout=1):return
        except HTTPError:return
        except URLError:time.sleep(.1)
    raise RuntimeError("local fixture startup timeout")

def write(path,content):
    path.write_text(content)
    path.chmod(0o600)
    return path

def emit(root,address,dsn,token,hook_key):
    binary=SERVER.parent/"examples/plugin-control-demo"
    descriptor=root/"notes.pb"
    demo=ROOT/"examples/plugin-control"
    subprocess.run(["protoc","--descriptor_set_out="+str(descriptor),"demo.proto"],cwd=demo,check=True)
    bundle=root/"bundle"
    pin=json.loads(subprocess.check_output(["python3",ROOT/"tools/package-plugin.py",
        demo/"release.json",binary,descriptor,bundle]))
    write(root/"gateway",token)
    write(root/"webhook",hook_key)
    def package(name,version,kind="installation",requires=False):
        obj=json.loads((bundle/"release.json").read_text())
        manifest=obj["manifest"]
        manifest.update(id=name,version=version)
        manifest["permissions"][0]["scope"]=kind
        manifest["settings"]["scopes"]=[kind]
        manifest["actions"][0]["scope"]=kind
        if name=="example.bound":
            manifest["settings"]["secretSlots"]=["auth-key"]
        if requires:
            manifest["requires"]=[{"installation":"base","kind":"extension","contract":"^1","version":"^1","capabilities":["notes.greet"]}]
        f=write(bundle/(name+"-"+version+".json"),json.dumps(obj))
        return {"entry":str(f),"sha256":hashlib.sha256(f.read_bytes()).hexdigest(),"endpoint":address,
            "tokenFile":"gateway","secretAliases":["sandbox"] if name=="example.bound" else []}
    v1={**pin,"endpoint":address,"tokenFile":"gateway","secretAliases":[]}
    v2=package("example.notes","2.0.0")
    runtime={"namespace":"example.alpha","dsnFile":str(dsn),"secretDirectory":str(root),
        "webhooks":{"events":"webhook"},"actions":"data.get data.put data.archive data.list data.export jobs.enqueue jobs.status jobs.list jobs.dead_letters jobs.cancel jobs.retry jobs.schedule jobs.unschedule jobs.schedules jobs.tick runtime.diagnostics".split()}
    layout={"installations":[{"id":"123","scope":{"kind":"installation"},"releases":[v1,v2]},
              {"id":"124","scope":{"kind":"project","id":"42"},"runtime":runtime,
              "releases":[package("example.alpha","1.0.0","project",True)]},
              {"id":"125","scope":{"kind":"organization","id":"77"},"releases":[package("example.bound","1.0.0","organization")]}]}
    return write(root/"catalog.json",json.dumps(layout))

def setup_database(admin):
    @contextmanager
    def connect(dsn):
        parsed=urlparse(dsn)
        assert parsed.hostname=="127.0.0.1" and parsed.path in ["/cloud","/postgres"]
        class SQL:
            def execute(self,statement):
                subprocess.run(["psql","-Xq","-v","ON_ERROR_STOP=1","-h","127.0.0.1","-p",str(parsed.port),"-U","postgres","-d",parsed.path[1:]],input=statement,text=True,check=True,env={**ENV,"PGPASSWORD":parsed.password})
        yield SQL()
    with connect(admin.replace("/cloud","/postgres")) as db:
        db.execute("CREATE DATABASE cloud")
        for role in ["api","worker","builder","reporter","reveal","operator_reveal"]:
            db.execute("CREATE ROLE spitzli_"+role+" NOLOGIN")
    subprocess.run([SERVER,"migrate"],env={**ENV,"CLOUD_ADMIN_DSN":admin},check=True,stdout=subprocess.DEVNULL)
    password=secrets.token_hex(32)
    with connect(admin) as db:
        db.execute(f"CREATE ROLE plugin_fixture LOGIN PASSWORD '{password}'")
        db.execute("""GRANT USAGE ON SCHEMA public TO plugin_fixture;
          GRANT SELECT ON cloud_schema,installation_config TO plugin_fixture;
          GRANT EXECUTE ON FUNCTION read_plugin_control(),plugin_control_receipt(text,text),
          apply_plugin_control(bigint,text,text,text,text,text,jsonb),expire_customer_invitations(text),
          bound_file_destinations(),read_saas_control(),change_saas_control(bigint,text,text,jsonb,bytea,text),
          save_installation_config(bigint,jsonb,jsonb,text,text,text[]),
          read_operator_iam(),operator_revoke_unlisted_viewer_grants(text,text[],text) TO plugin_fixture;
          INSERT INTO workspaces(id) VALUES(1);
          INSERT INTO organizations(id,slug,name) VALUES(77,'test-account','Fixture');
          INSERT INTO projects(id,workspace,quota) VALUES(42,1,1);""")
    return f"postgresql://plugin_fixture:{password}@127.0.0.1:{urlparse(admin).port}/cloud"

def run():
    with ExitStack() as stack:
        root=Path(stack.enter_context(tempfile.TemporaryDirectory()))
        admin=stack.enter_context(_postgres())
        dsn=setup_database(admin)
        runtime=stack.enter_context(runtime_fixture(SERVER,"example.alpha",admin=admin))
        issuer=stack.enter_context(process(["bun","-e",ISSUER],{},stdout=subprocess.PIPE,text=True))
        auth=json.loads(issuer.stdout.readline())
        token=secrets.token_hex(32)
        hook_key=secrets.token_hex(32)
        address=port()
        endpoint=port()
        demo=stack.enter_context(process([SERVER.parent/"examples/plugin-control-demo"],
            {"PLUGIN_GATEWAY_TOKEN":token,"PLUGIN_INSTALLATION":"123","PLUGIN_LISTEN":endpoint}))
        start("http://"+endpoint+"/readyz",demo)
        catalog=emit(root,endpoint,runtime,token,hook_key)
        config=write(root/"operator.json",json.dumps({"operator_identity":auth["identity"]}))
        env={"CLOUD_PLUGIN_CATALOG":str(catalog),"CLOUD_CONFIG_DSN":dsn,"CLOUD_CONFIG_LISTEN":address}
        cmd=[SERVER,"--config",config]
        subprocess.run([*cmd,"config-import"],env={**ENV,**env},check=True,stdout=subprocess.DEVNULL)
        origin="http://"+address
        url=origin+"/v1/operator/plugin-control"
        def boot():
            server=stack.enter_context(process([*cmd,"config-serve"],env,stdout=subprocess.DEVNULL))
            start(url+"/catalog",server)
            return server
        # No artifact should become usable under a pin for different bytes.
        desc=root/"bundle/descriptor.pb"
        saved=desc.read_bytes()
        desc.write_bytes(saved+b"x")
        denied=subprocess.run([*cmd,"config-serve"],cwd=ROOT,env={**ENV,**env},capture_output=True,timeout=12)
        assert denied.returncode!=0 and b"artifact digest mismatch" in denied.stderr
        desc.write_bytes(saved)
        server=boot()
        def send(path,body=None,status=200,who="staff",step=None,headers=None):
            h={"Content-Type":"application/json",**(headers or {})}
            if who:h["Authorization"]="Bearer "+auth[who]
            if step:h["x-spitzli-step-up"]=auth[step]
            data=body if isinstance(body,bytes) or body is None else json.dumps(body).encode()
            try: response=LOCAL.open(Request(url+path,data,headers=h),timeout=10)
            except HTTPError as error:response=error
            with response:
                assert response.status==status,(path,response.status,status)
                return json.load(response) if status==200 else status
        def call(id,method,body,status=200,step="fresh"):
            return send("/"+id+"/"+method,body,status,step=step)
        call.hook=lambda id,endpoint,body,signature,status:send("/webhooks/"+id+"/"+endpoint,body,status,who=None,headers={"spitzli-signature":signature})
        def body(rev,**kw):return dict(revision=rev,operationId=secrets.token_hex(16),**kw)
        def control(id,m,rev,**kw):
            result=call(id,m,body(rev,**kw))
            assert result["revision"]==rev+1,(m,result)
        send("/catalog",who=None,status=401)
        send("/catalog",who="other",status=403)
        catalog_response=send("/catalog")
        assert catalog_response["host"]["uiBridge"]=="1.0.0"
        items=catalog_response["items"]
        assert items[0]["releases"][0]["compatible"]
        call("124","install",body(0,digest=items[1]["digest"]),409)
        assert [i["id"] for i in items]==["123","124","125"]
        assert token not in json.dumps(items)
        assert len(send("/openapi.json")["paths"])==10
        key=body(0,digest=items[0]["digest"])
        call("123","install",key,403,None)
        call("123","install",key,403,"stale")
        call("123","install",key)
        assert call("123","install",key)["result"]["replayed"]
        call("123","configure",body(1,settings={"bad":"value"},secrets={}),422)
        call("123","configure",body(1,settings={"prefix":"Hello"},secrets={"x":"not-approved"}),403)
        call("123","configure",body(1,settings={"prefix":"Bearer forbidden"},secrets={}),422)
        writes=[body(1,settings={"prefix":"Hallo "},secrets={}) for _ in range(2)]
        def simultaneous(payload):
            try:
                return call("123","configure",payload)["revision"]
            except AssertionError as error:
                if error.args[0]==("/123/configure",409,200):return 409
                raise
        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(simultaneous,writes))==[2,409]

        call("123","activate",body(1,grants=[]),409)
        call("123","activate",body(2,grants=["other"]),403)
        # Exercise the installed CLI against the same operator and provider.
        operator = {**ENV, "SPITZLI_OPERATOR_ORIGIN": origin,
            "SPITZLI_OPERATOR_TOKEN_FILE": str(write(root/"access",auth["staff"])),
            "SPITZLI_OPERATOR_STEP_UP_FILE": str(write(root/"proof",auth["fresh"]))}
        def addon(*args):
            reply = subprocess.run([SERVER.parent/"spitzli","--output","json","addon",*args],
                cwd=root,env=operator,capture_output=True,check=True,timeout=15)
            return json.loads(reply.stdout)
        grants = write(root/"grants.json",json.dumps({"grants":["notes.greet"]}))
        activate = ("manage","123","activate","--input",grants,"--revision","2",
            "--operation-id",secrets.token_hex(16),"--confirm")
        assert addon(*activate)["revision"] == 3
        assert addon(*activate)["result"]["replayed"]
        assert addon("describe","123")["actions"][0]["name"] == "greet"
        greeting = write(root/"greeting.json",json.dumps({"name":"CLI"}))
        command = ("run","123","greet","--input",greeting,"--revision","3",
            "--operation-id",secrets.token_hex(16),"--confirm")
        assert addon(*command)["result"]["greeting"] == "Hallo CLI"
        assert addon(*command)["result"]["replayed"]
        assert call("123","diagnostics",body(3))["result"]["healthy"]
        greet=body(3,action="greet",input={"name":"Ada"})
        call("123","invoke",body(3,action="greet",input={"name":""}),422)
        assert call("123","invoke",greet)["result"]["greeting"]=="Hallo Ada"
        assert call("123","invoke",greet)["result"]["replayed"]
        call("123","invoke",dict(greet,input={"name":"Other"}),409)
        repeated=body(3,action="greet",input={"name":"Parallel"})
        def again(_):
            try:
                reply=call("123","invoke",repeated)["result"]
                return reply.get("greeting","replayed")
            except AssertionError as error:
                if error.args[0]==("/123/invoke",409,200):return "in-progress"
                raise
        with ThreadPoolExecutor(max_workers=4) as pool:
            outcomes=list(pool.map(again,range(4)))
        assert outcomes.count("Hallo Parallel")==1,outcomes
        control("125","install",0,digest=items[2]["digest"])
        call("125","activate",body(1,grants=[]),403)
        control("125","configure",1,settings={"prefix":"Organization "},secrets={"auth-key":"sandbox"})
        control("125","activate",2,grants=["notes.greet"])
        assert send("/catalog")["items"][2]["secrets"]=={"auth-key":"sandbox"}
        database=urlparse(admin)
        subprocess.run(["psql","-Xq","-v","ON_ERROR_STOP=1","-h","127.0.0.1","-p",str(database.port),"-U","postgres","-d","cloud"],
            input="UPDATE organizations SET archived_at=clock_timestamp() WHERE id=77;",text=True,check=True,env={**ENV,"PGPASSWORD":database.password})
        call("125","invoke",body(3,action="greet",input={"name":"Archived"}),403)
        control("125","disable",3)
        control("125","uninstall",4)
        print("Lifecycle, concurrent replay, scope revocation, secret aliases and real provider passed.",flush=True)
        transports(origin,url,auth,send,body,root)
        subprocess.run(["bun","tests/plugin_control_ui.ts"],cwd=ROOT,env=ENV,check=True,timeout=35,text=True,
            input=json.dumps({"coreOrigin":origin,"accessToken":auth["staff"],"stepUp":auth["fresh"],"installation":"123"}))
        control("124","install",0,digest=items[1]["digest"])
        call("124","activate",body(1,grants=items[1]["permissions"]),409)
        control("124","bind",1,dependencies={"base":["123"]})
        control("124","activate",2,grants=items[1]["permissions"])
        exercise(call,"124",3,hook_key)
        server.terminate()
        server.wait(timeout=10)
        boot()
        assert send("/catalog")["items"][1]["state"]=="active"
        control("123","disable",3)
        call("124","invoke",body(3,action="data.list",input={}),409)
        call("123","uninstall",body(4),409)
        control("124","disable",3)
        call("123","uninstall",body(4),409)
        call("123","upgrade",body(4,digest=items[0]["releases"][1]["digest"],settings={"prefix":"New "},secrets={}),409)
        control("124","uninstall",4)
        control("123","upgrade",4,digest=items[0]["releases"][1]["digest"],settings={"prefix":"New "},secrets={})
        control("123","upgrade",5,digest=items[0]["digest"],settings={"prefix":"Old "},secrets={})
        control("123","uninstall",6)
        call("123","install",body(7,digest=items[0]["digest"]),409)
        print("Upgrade, rollback, dependency fences, restart and tombstones passed.")

def transports(origin,url,auth,send,body,root):
    from websockets.sync.client import connect
    subprocess.run([SERVER.parent/"examples/plugin-control-transports"],cwd=ROOT,check=True,timeout=20,env={
        **ENV,"PLUGIN_CORE_URL":origin,"PLUGIN_INSTALLATION":"123","PLUGIN_ACCESS_TOKEN":auth["staff"]})
    def command(name):return body(3,action="greet",input={"name":name})
    with connect(url.replace("http://","ws://")+"/ws",additional_headers={"Authorization":"Bearer "+auth["staff"]},proxy=None) as ws:
        ws.send(json.dumps(dict(id="one",method="invoke",installationId="123",request=command("WS"))))
        assert json.loads(ws.recv(timeout=10))["result"]["result"]["greeting"]=="Hallo WS"
    cert,key=root/"cert.pem",root/"key.pem"
    subprocess.run(["openssl","req","-x509","-newkey","ec","-pkeyopt","ec_paramgen_curve:prime256v1",
        "-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
        "-keyout",key,"-out",cert],check=True,capture_output=True)
    addr=port()
    context=ssl.create_default_context(cafile=str(cert))
    with process(["socat",f"OPENSSL-LISTEN:{addr.split(':')[1]},bind=127.0.0.1,cert={cert},key={key},verify=0,reuseaddr,fork",
                  "TCP:"+origin.removeprefix("http://")],{},stderr=subprocess.DEVNULL) as edge:
        for _ in range(60):
            if edge.poll() is not None:raise RuntimeError("local TLS proxy failed")
            try:
                session=connect("wss://"+addr+"/v1/operator/plugin-control/ws",ssl=context,
                    additional_headers={"Authorization":"Bearer "+auth["staff"]},proxy=None,open_timeout=5)
                break
            except ConnectionRefusedError:time.sleep(.1)
        else: raise RuntimeError("local TLS timeout")
        with session as ws:
            ws.send(json.dumps(dict(id="tls",method="invoke",installationId="123",request=command("WSS"))))
            assert json.loads(ws.recv(timeout=10))["result"]["result"]["greeting"]=="Hallo WSS"
    def mcp(method,params):
        doc=send("/mcp",dict(jsonrpc="2.0",id=1,method=method,params=params),headers={"Accept":"application/json, text/event-stream","MCP-Protocol-Version":"2025-11-25"})
        return doc["result"]
    assert "plugin.123.greet" in [t["name"] for t in mcp("tools/list",{})["tools"]]
    result=mcp("tools/call",{"name":"plugin.123.greet","arguments":body(3,input={"name":"MCP"})})
    assert result["structuredContent"]["result"]["greeting"]=="Hallo MCP"
    print("gRPC, WS, WSS via TLS termination and MCP passed.",flush=True)

if __name__=="__main__":run()
