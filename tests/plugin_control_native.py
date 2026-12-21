"""All five private PluginControl calls against a fresh local Core + PostgreSQL.

Requires Python grpcio, protobuf, protoc, the Core binaries and the same
local test dependencies as plugin_control.py. No operator credentials from
the environment are accepted. The gRPC client only uses the fixture IdP.
"""
import grpc
import hashlib
import json
import secrets
import subprocess
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

from plugin_control import (
    SERVER, ROOT, ENV, _postgres, runtime_fixture, ISSUER, setup_database,
    process, port, emit, write, start, LOCAL, Request,
)


def test_native_control():
    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        generated = root / "generated"
        generated.mkdir()
        subprocess.run(["protoc", "-Icontracts", "--python_out=" + str(generated),
                        "contracts/spitzli/plugin/control/v1/control.proto",
                        "contracts/spitzli/provider/common/v1/common.proto"], cwd=ROOT, check=True)
        sys.path.insert(0, str(generated))
        try:
            from spitzli.plugin.control.v1 import control_pb2 as p
        finally:
            sys.path.remove(str(generated))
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
        server=stack.enter_context(process([*cmd,"config-serve"],env,stdout=subprocess.DEVNULL))
        start(url+"/catalog",server)
        metadata=[("authorization","Bearer "+auth["staff"]),("x-spitzli-step-up",auth["fresh"])]
        with LOCAL.open(Request(url+"/catalog",headers=dict(metadata)),timeout=4) as resp:
            item=json.load(resp)["items"][0]
        ch=stack.enter_context(grpc.insecure_channel(address))
        def rpc(name, req, *, op=None, expect=None, mfa=True, extra=()):
            f=ch.unary_unary("/spitzli.plugin.control.v1.PluginControl/"+name,request_serializer=lambda x:x.SerializeToString(),
                response_deserializer=(p.Configuration if "Configuration" in name else p.PluginInstallation).FromString)
            headers=list(metadata[:2 if mfa else 1])
            headers.extend(extra)
            if op:headers.append(("x-spitzli-operation-id",op))
            try:result=f(req,timeout=8,metadata=headers)
            except grpc.RpcError as e:
                if e.code()==expect:return
                raise AssertionError((name,e.code(),expect)) from None
            assert not expect,(name,expect)
            return result
        rel=lambda n:p.ReleaseRef(plugin_id=item["plugin"],version=item["releases"][n]["version"],manifest_sha256=bytes.fromhex(item["releases"][n]["digest"]))
        scope=p.Scope(installation=p.InstallationScope())
        install=p.InstallPluginRequest(scope=scope,release=rel(0),idempotency_key=secrets.token_hex(16))
        rpc("Install",install,mfa=False,expect=grpc.StatusCode.PERMISSION_DENIED)
        rpc("Install",install,extra=[("x-spitzli-installation-id","124")],
            expect=grpc.StatusCode.PERMISSION_DENIED)
        rpc("Install",install,op=secrets.token_hex(16),expect=grpc.StatusCode.INVALID_ARGUMENT)
        assert rpc("Install",install,extra=[("x-spitzli-installation-id","123")]).revision==1
        assert rpc("Install",install).revision==1
        read=p.ReadConfigurationRequest(installation_id="123",scope=scope)
        before=rpc("ReadConfiguration",read)
        assert before.settings.values.value.endswith(b"Default ")
        assert before.settings.schema.descriptor_sha256 == hashlib.sha256((root/"notes.pb").read_bytes()).digest()
        assert before.settings.schema.version == 1
        assert not before.settings.secrets
        change=p.ReplaceConfigurationRequest(installation_id="123",replacement=p.ConfigurationReplacement(scope=scope,expected_revision=1,settings=before.settings))
        change.replacement.settings.values.value=b"\x0a\x06Hallo "
        rpc("ReplaceConfiguration",change,expect=grpc.StatusCode.INVALID_ARGUMENT)
        change.replacement.settings.schema.version+=1
        rpc("ReplaceConfiguration",change,op=secrets.token_hex(16),expect=grpc.StatusCode.FAILED_PRECONDITION)
        change.replacement.settings.schema.version-=1
        original=change.replacement.settings.values.type_url
        change.replacement.settings.values.type_url="type.googleapis.com/example.notes.v1.Output"
        rpc("ReplaceConfiguration",change,op=secrets.token_hex(16),expect=grpc.StatusCode.INVALID_ARGUMENT)
        change.replacement.settings.values.type_url=original
        change.replacement.settings.values.value+=bytes([16,1])  # undeclared field 2
        rpc("ReplaceConfiguration",change,op=secrets.token_hex(16),expect=grpc.StatusCode.INVALID_ARGUMENT)
        change.replacement.settings.values.value=change.replacement.settings.values.value[:-2]
        op=secrets.token_hex(16)
        assert rpc("ReplaceConfiguration",change,op=op).revision==2
        assert rpc("ReplaceConfiguration",change,op=op).revision==2
        rpc("ReplaceConfiguration",change,op=secrets.token_hex(16),expect=grpc.StatusCode.FAILED_PRECONDITION)
        def transition(rev,**kw):
            return rpc("ChangeInstallation",p.ChangeInstallationRequest(installation_id="123",expected_revision=rev,**kw),op=secrets.token_hex(16))
        grant=p.CapabilityGrant(capability="notes.greet",scope=scope)
        invalid_grant=p.CapabilityGrant(capability="notes.greet",scope=p.Scope(project_id="42"))
        rpc("ChangeInstallation",p.ChangeInstallationRequest(installation_id="123",expected_revision=2,
            activate=p.ActivateInstallation(grants=[invalid_grant])),op=secrets.token_hex(16),
            expect=grpc.StatusCode.PERMISSION_DENIED)
        assert transition(2,activate=p.ActivateInstallation(grants=[grant])).revision==3
        assert rpc("ReadInstallation",p.ReadInstallationRequest(installation_id="123")).state==p.INSTALLATION_STATE_ACTIVE
        subprocess.run([SERVER.parent/"examples/plugin-control-transports"],check=True,timeout=25,env={**ENV,"PLUGIN_CORE_URL":origin,"PLUGIN_ACCESS_TOKEN":auth["staff"],"PLUGIN_INSTALLATION":"123"})
        assert transition(3,disable=p.DisableInstallation()).revision==4
        replacement=p.ConfigurationReplacement(scope=scope,expected_revision=4,
            settings=rpc("ReadConfiguration",read).settings)
        migration=p.ConfigurationMigration(replacements=[replacement])
        assert transition(4,change_release=p.ChangeRelease(destination=rel(1),migration=migration)).revision==5
        assert transition(5,replace_dependencies=p.ReplaceDependencies()).revision==6
        assert transition(6,uninstall=p.UninstallInstallation()).revision==7
        rpc("ReadConfiguration",read,expect=grpc.StatusCode.NOT_FOUND)
        assert rpc("Install",install).revision==1
        assert rpc("ReadInstallation",p.ReadInstallationRequest(installation_id="123")).state==p.INSTALLATION_STATE_UNINSTALLED
        print("Native PluginControl lifecycle, MFA, CAS, invalid schema, replay, upgrade and tombstone verified")


if __name__ == "__main__":
    test_native_control()
