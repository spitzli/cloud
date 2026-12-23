import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { now, sealCookie, type ConsoleConfig } from "../console/auth.js";
import { page, withShell } from "../console/view.js";
import { createOperator } from "./server.js";
import { operatorPermission, operatorRequestPermissions } from "./iam-access.js";

const origin = "https://operator.example.eu";
const json = (path:string, value:unknown, method="PUT") => new Request(origin+path,{
  method, headers:{"content-type":"application/json"}, body:JSON.stringify(value),
});
const post = (path:string, values:Record<string,string>) => new Request(origin+path,{
  method:"POST", body:new URLSearchParams(values),
});

test("operator route and method select a specific permission", () => {
  for (const [method, path, permission] of [
    ["GET","/docs","console.read"],
    ["GET","/plugins/ui/project.checklist/notes/context","plugins.read"],
    ["POST","/plugins/example.store.v1/main","plugins.write"],
    ["GET","/plugins/control/9007199254740995","plugins.read"],
    ["GET","/setup","config.read"],
    ["POST","/setup","config.write"],
    ["POST","/updates","updates.manage"],
    ["GET","/identity","identity.read"],
    ["POST","/identity","identity.write"],
    ["GET","/customers","customers.read"],
    ["POST","/customers","customers.invite"],
    ["POST","/customers/123/retry","customers.invite"],
    ["POST","/customers/123/remove","customers.write"],
    ["POST","/customers/123/reconcile","customers.write"],
    ["GET","/instances/123","instances.read"],
    ["POST","/instances/123/secrets/database/reveal","instances.reveal"],
    ["POST","/instances/123/viewer/grant","viewer.access"],
    ["POST","/instances/123/viewer/open","viewer.access"],
    ["POST","/offerings/123/revisions/3/activate","offerings.write"],
    ["GET","/plugins/hetzner/server-types.json","infrastructure.read"],
    ["GET","/plugins/stripe/settings.json","stripe.read"],
  ] as const) {
    expect(operatorPermission(method,path)).toBe("operator."+permission);
  }
  for(const path of ["/","/account/settings","/plugins/stripe/other","/plugins/stripe/connect/extra",
    "/plugins/control/abc","/plugins/hetzner/settings.json/","/instances/not-an-id","/instances/1/viewer/open","/customers/1/remove"]){
    expect(operatorPermission("GET",path)).toBe("");
  }
  expect(operatorPermission("DELETE","/plugins/stripe/settings.json")).toBe("");
});

test("billing, Stripe and plugin commands cannot select a cheaper privilege via duplicate fields",async()=>{
  for(const [path,key,action,permissions] of [
    ["/plugins/billing/manage","action","snapshot",["operator.billing.read"]],
    ["/plugins/billing/manage","action","policy",["operator.billing.policy"]],
    ["/plugins/billing/manage","action","preferences",["operator.billing.write"]],
    ["/plugins/billing/manage","action","checkout",["operator.billing.write"]],
    ["/plugins/control/123","method","diagnostics",["operator.plugins.read"]],
    ["/plugins/control/123","method","invoke",["operator.plugins.write"]],
    ["/plugins/stripe/connect","action","product",["operator.stripe.write"]],
    ["/plugins/stripe/connect","action","configuration",["operator.stripe.write","operator.stripe.credentials"]],
    ["/plugins/stripe/connect","action","stripe-rollback",["operator.stripe.write","operator.stripe.credentials"]],
    ["/plugins/stripe/connect","action","stripe-test",["operator.stripe.credentials"]],
  ] as const){
    const request=post(path,{[key]:action});
    expect(await operatorRequestPermissions(request)).toEqual([...permissions]);
    expect((await request.formData()).get(key)).toBe(action);
    const duplicate=new URLSearchParams({[key]:action});
    duplicate.append(key,"unrecognized");
    expect(await operatorRequestPermissions(new Request(origin+path,{method:"POST",body:duplicate}))).toEqual([]);
    expect(await operatorRequestPermissions(post(path,{[key]:"unrecognized"}))).toEqual([]);
  }
});

test("OAuth callback and credential bootstrap require credential access independently of payment settings",async()=>{
  const credentials=["operator.stripe.write","operator.stripe.credentials"];
  expect(await operatorRequestPermissions(new Request(origin+"/plugins/stripe/connect/oauth/callback?code=example"))).toEqual(credentials);
  expect(await operatorRequestPermissions(json("/plugins/stripe/settings.json",{rollback:true}))).toEqual(credentials);
  expect(await operatorRequestPermissions(json("/plugins/stripe/settings.json",{},"POST"))).toEqual(["operator.stripe.credentials"]);
});

test.each(["cloudflare","hetzner"])("%s HTML and JSON distinguish ordinary settings from credential changes",async id=>{
  const path="/plugins/"+id+"/settings";
  const write=["operator.infrastructure.write"];
  const rotate=[...write,"operator.infrastructure.credentials"];
  expect(await operatorRequestPermissions(post(path,{action:"save",token:""}))).toEqual(write);
  expect(await operatorRequestPermissions(post(path,{action:"save",token:"example"}))).toEqual(rotate);
  expect(await operatorRequestPermissions(post(path,{action:"rollback"}))).toEqual(rotate);
  expect(await operatorRequestPermissions(post(path,{action:"save",useDeploymentToken:"yes"}))).toEqual(rotate);
  expect(await operatorRequestPermissions(json(path+".json",{features:[],useDeploymentToken:false}))).toEqual(write);
  for(const input of [{token:"example"},{rollback:true},{reset:true},{useDeploymentToken:true}]){
    const request=json(path+".json",input);
    expect(await operatorRequestPermissions(request)).toEqual(rotate);
    expect(await request.json()).toEqual(input);
  }
});

test("connection tests, fallback credentials and input limits fail closed",async()=>{
  const api="/plugins/cloudflare/test.json";
  const read=["operator.infrastructure.read"];
  expect(await operatorRequestPermissions(json(api,{},"POST"))).toEqual(read);
  expect(await operatorRequestPermissions(json(api,{token:"example"},"POST"))).toEqual([...read,"operator.infrastructure.credentials"]);
  expect(await operatorRequestPermissions(post("/plugins/hetzner/settings",{action:"test",token:"example"}))).toEqual([...read,"operator.infrastructure.credentials"]);
  expect(await operatorRequestPermissions(json("/plugins/dedicated-vm/settings.json",{rollback:true}))).toEqual(["operator.infrastructure.write"]);
  expect(await operatorRequestPermissions(post("/plugins/hetzner/settings",{action:"save",token:"x".repeat(32768)}))).toEqual([]);
  expect(await operatorRequestPermissions(json("/plugins/stripe/settings.json",{account:"x".repeat(4096)}))).toEqual([]);
  expect(await operatorRequestPermissions(new Request(origin+api,{method:"POST",body:"{}",headers:{"content-type":"text/plain"}}))).toEqual([]);
  expect(await operatorRequestPermissions(new Request(origin+api,{method:"POST",body:"{",headers:{"content-type":"application/json"}}))).toEqual([]);
});

test("the mounted operator rechecks permissions before local provider, callback and direct API dispatch", async () => {
  const config: ConsoleConfig = {
    origin, issuer:origin, coreOrigin:"http://127.0.0.1:8090", basePath:"/operator", scopes:"openid",
    key:randomBytes(32), port:3002, bind:"127.0.0.1", clientId:"staff", operatorIam:true,
    providerSettings:true, managedServices:["cloudflare","hetzner","dedicated-vm"],
    cloudflareLive:true, computeLive:true, stripeLive:true,
    stripePlugin:{origin:"http://127.0.0.1:8790",tokenFile:"/unused"},
  };
  const cookie = sealCookie(config,"__Secure-spitzli-operator-session",
    {csrf:"fixture",accessToken:"fixture"},now()+60,"/operator").split(";")[0]!;
  const calls:string[] = [];
  const app = createOperator(config,(url,init)=>{
    const headers=new Headers(init?.headers);
    calls.push(url+" "+headers.get("x-spitzli-require"));
    return Promise.resolve(new Response(null,{status:403}));
  });
  for (const [request, expected] of [
    [json("/operator/plugins/cloudflare/settings.json",{rollback:true}),"operator.infrastructure.write,operator.infrastructure.credentials"],
    [post("/operator/plugins/hetzner/settings",{csrf:"fixture",action:"save",token:"example"}),"operator.infrastructure.write,operator.infrastructure.credentials"],
    [new Request(origin+"/operator/plugins/stripe/connect/oauth/callback?state=example"),"operator.stripe.write,operator.stripe.credentials"],
    [post("/operator/plugins/billing/manage",{csrf:"fixture",action:"policy"}),"operator.billing.policy"],
    [new Request(origin+"/operator/plugins/hetzner/server-types.json"),"operator.infrastructure.read"],
    [new Request(origin+"/operator/plugins/stripe/settings.json"),"operator.stripe.read"],
    [new Request(origin+"/operator/plugins/ui/test/panel/context"),"operator.plugins.read"],
    [post("/operator/instances/42/secrets/password/reveal",{csrf:"fixture"}),"operator.instances.reveal"],
    [post("/operator/updates",{csrf:"fixture"}),"operator.updates.manage"],
  ] as const){
    request.headers.set("cookie",cookie);
    request.headers.set("origin",origin);
    expect((await app(request)).status).toBe(403);
    expect(calls.splice(0)).toEqual([config.coreOrigin+"/v1/operator/me "+expected]);
  }
});

test("operator wordmark and back links respect the current role on every render", async () => {
  for (const [home, parent, expected] of [
    ["/iam/access", "/setup", "/iam/access"],
    ["/iam/access", "/plugins", "/iam/access"],
    ["/iam/access", "/instances", "/instances"],
    ["/setup", "/plugins", "/plugins"],
  ] as const) {
    const handler = withShell({
      operator:true, accounts:false, updates:false,
      operatorAccess: href => home === "/setup" || ["/iam/access", "/instances"].includes(href),
    }, () => Promise.resolve(page("Test", "", 200, {parent:{href:parent,label:"Back"}})));
    const markup = await (await handler(new Request(origin+"/instances/42"))).text();
    expect(markup).toContain(`class="brand" href="${home}"`);
    expect(markup).toContain(`class="area back" href="${expected}"`);
    if(home === "/iam/access")expect(markup).not.toContain('href="/setup"');
  }
});
