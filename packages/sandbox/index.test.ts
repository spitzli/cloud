import {test, expect} from "bun:test";
import {Code} from "@connectrpc/connect";
import {VirtualMachines,VmState} from "@spitzli/hetzner";
import {defineSandbox} from "@spitzli/plugin";
import {Billing} from "@spitzli/billing";
import {WorkloadLogs} from "@spitzli/hosting";
import {Cache} from "@spitzli/cache";
import {createSandbox,services,scenarios,installationId} from "./src/index.js";

async function rejects(call:Promise<unknown>, code:Code){
  const error:unknown=await call.catch((e:unknown)=>e);
  expect(error).toMatchObject({code});
}
test("each generated package registers real service methods and isolates duplicate routes",()=>{
  for(const id of Object.keys(services) as (keyof typeof services)[]){
    const sandbox=createSandbox({plugins:[id]});
    expect(sandbox.methods.length).toBeGreaterThan(0);
    expect(sandbox.scenarios).toEqual(scenarios(id));
  }
  expect(()=>createSandbox({plugins:["cloudflare","hetzner-dns"]})).toThrow("one implementation");
  expect(()=>createSandbox({scenario:"production"})).toThrow();
});

test("in-memory sandbox is reset by creating a fresh instance",async()=>{
  const a=createSandbox({plugins:["cache","hetzner"],scenario:"empty"});
  const b=createSandbox({plugins:["cache","hetzner"],scenario:"empty"});
  await a.context.client(Cache).put({key:"demo",value:new Uint8Array([5])});
  expect((await b.context.client(Cache).get({key:"demo"})).value).toBeUndefined();
  expect((await a.context.client(Cache).get({key:"demo"})).value).toEqual(new Uint8Array([5]));
  expect((await a.context.client(VirtualMachines).observe({installationId})).state).toBe(VmState.ABSENT);
});
test("typed local definitions work without editing the host",async()=>{
  const custom=defineSandbox({id:"demo",service:VirtualMachines,scenarios:["demo"],
    create:()=>({inspect:()=>({provider:"demo"})})});
  const runtime=createSandbox({definitions:[custom],scenario:"demo"});
  const vm=runtime.context.client(VirtualMachines);
  expect((await vm.inspect({})).provider).toBe("demo");
  await rejects(vm.listProfiles({}),Code.Unimplemented);
});
test("errors, read-only and cross-scope access fail explicitly",async()=>{
  for(const [scenario,code] of [["offline",Code.Unavailable],["rate-limited",Code.ResourceExhausted],
    ["permission-denied",Code.PermissionDenied]] as const){
    await rejects(createSandbox({scenario}).context.client(VirtualMachines).inspect({}),code);
  }
  const r=createSandbox({plugins:["hetzner","hosting","billing"],scenario:"read-only",scope:{kind:"project",id:"42"}});
  const vm=r.context.client(VirtualMachines);
  await rejects(vm.delete({installationId}),Code.PermissionDenied);
  await rejects(vm.observe({installationId:"9007199254740994"}),Code.PermissionDenied);
  await rejects(r.context.client(Billing).snapshot({}),Code.PermissionDenied);
  const stream=r.context.client(WorkloadLogs).readRuntimeLogs({project:"43"});
  await rejects(stream[Symbol.asyncIterator]().next(),Code.PermissionDenied);
  expect((await vm.listProfiles({})).profiles.length).toBeGreaterThan(0);
});

test("account fixtures isolate subjects and project streams reject missing projects",async()=>{
  const {IdentityProvider}=await import("@spitzli/zitadel");
  const subject="9007199254740994";
  const runtime=createSandbox({plugins:["zitadel","hetzner"],scope:{kind:"account",id:subject}});
  expect(runtime.context.auth.subject).toBe(subject);
  const user=runtime.context.client(IdentityProvider);
  expect((await user.getAccount({subject})).subject).toBe(subject);
  await rejects(user.getAccount({subject:"5"}),Code.PermissionDenied);
  await rejects(runtime.context.client(VirtualMachines).listProfiles({}),Code.PermissionDenied);
  const logs=createSandbox({plugins:["hosting"],scope:{kind:"project",id:"42"}}).context.client(WorkloadLogs);
  await rejects(logs.readRuntimeLogs({})[Symbol.asyncIterator]().next(),Code.PermissionDenied);
  expect(()=>createSandbox({definitions:[{id:"",service:VirtualMachines,scenarios:["populated"],create:()=>({})}]})).toThrow();
});
