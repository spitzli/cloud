import { expect,test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { type ConsoleConfig, type Fetch, now, sealCookie } from "../console/auth.js";
import { applyCloudflare, current, prepareCloudflare, visible } from "./cloudflare-store.js";
import { cloudflareSettings } from "./cloudflare-settings.js";
import { createOperator } from "./server.js";
import { Outdated } from "./provider-settings.js";

const origin="https://console.example.eu";
const base=origin+"/operator/plugins/cloudflare/";
const zone="a".repeat(32);
const other="b".repeat(32);
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"cf-operator-"));
 const p={key:join(root,"key"),source:join(root,"cloudflare.yml"),state:join(root,"encrypted"),token:join(root,"credential"),runtime:join(root,"active")};
 writeFileSync(p.source,JSON.stringify({zone,suffix:"example.org",features:["address"]}));
 writeFileSync(p.key,randomBytes(32));writeFileSync(p.token,"default-fixture");
 prepareCloudflare(p);
 const config:ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",clientId:"staff",scopes:"openid",key:randomBytes(32),port:3002,
   bind:"127.0.0.1",managedServices:["cloudflare"],providerSettings:true,cloudflareLive:true,basePath:"/operator"};
 const session={accessToken:"staff-fixture",csrf:"csrf-fixture"};
 const state={staff:true,live:false,offer:"",fail:false,upstream:0,expected:"default-fixture"};
 const fetcher:Fetch=(url,init)=>{
   const auth=new Headers(init?.headers).get("authorization");
   expect(init?.redirect).toBe("error");
   const reply=(obj:object,status=200)=>Promise.resolve(Response.json(obj,{status}));
   if(url.startsWith(config.coreOrigin+"/v1/operator/")){
     expect(auth).toBe("Bearer staff-fixture");
     if(url.endsWith("/saas"))return reply({namedStaff:state.staff});
     if(url.endsWith("/instances"))return reply({items:[{state:"deleted"}],nextCursor:"123"});
     if(url.endsWith("/instances?after=123"))return reply({items:state.live?[{state:"running"}]:[],nextCursor:null});
     if(url.endsWith("/offerings"))return reply({offerings:state.offer?[{activeRevision:1,revisions:[{revision:1,spec:{target:{runner:"dedicated-vm",address_domain:state.offer}}}]}]:[]});
     throw new Error("unexpected Core request");
   }
   expect(auth).toBe("Bearer "+state.expected);
   expect(url.startsWith("https://api.cloudflare.com/client/v4/zones")).toBeTrue();
   state.upstream++;
   if(state.fail)return reply({errors:[{message:"DO-NOT-RENDER"}]},403);
   const item={id:zone,name:"example.org",status:"active",account:{id:"private"}};
   if(url.includes("dns_records"))return reply({success:true,result:[{content:"private"}]});
   if(url.includes("page="))return reply({success:true,result:[item],result_info:{total_pages:1}});
   return reply({success:true,result:url.endsWith(other)?{...item,id:other,name:"other.org"}:item});
 };
 const request=(path:string,data?:object,match=visible(current(p)).etag,csrf=session.csrf,site=origin)=>{
   const url=origin+"/plugins/cloudflare/"+path;
   const req=data?new Request(url,{method:path==="settings.json"?"PUT":"POST",headers:{origin:site,"content-type":"application/json","x-csrf-token":csrf,"if-match":match},body:JSON.stringify(data)}):new Request(url);
   return cloudflareSettings({config,fetcher,session,request:req},"request",()=>Promise.resolve("available"),p);
 };
 return {root,p,config,session,state,fetcher,request,close:()=>rmSync(root,{recursive:true,force:true})};
}
test("Cloudflare discovery and testing keep old credentials, API errors and DNS records private",async()=>{
 const f=fixture();
 try{
  const catalog=await f.request("zones.json",{});
  expect(await catalog.json()).toEqual({zones:[{id:zone,name:"example.org",status:"active"}]});
  expect((await f.request("test.json",{zone,suffix:"outsideexample.org"})).status).toBe(422);
  f.state.expected="temporary";
  const result=await f.request("test.json",{token:"temporary",zone,suffix:"app.example.org"});
  expect(await result.json()).toEqual({zone:{id:zone,name:"example.org",status:"active"},dnsRead:true});
  f.state.fail=true;
  const denied=await f.request("settings.json",{token:"temporary"});
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("DO-NOT-RENDER");
  expect(current(f.p).revision).toBe(0);
  expect(current(f.p).token).toBeNull();
 }finally{f.close()}
});
test("Cloudflare live apply is encrypted, recoverable and revision checked",async()=>{
 const f=fixture();
 try{
  const previous=current(f.p);
  const old=visible(previous).etag;
  f.state.expected="secret-fixture";
  const res=await f.request("settings.json",{token:"secret-fixture",features:["proxy","address","tunnel","records"]});
  expect(res.status).toBe(200);
  expect(await res.text()).not.toContain("secret-fixture");
  expect(readFileSync(f.p.state,"utf8")).not.toContain("secret-fixture");
  expect(statSync(f.p.runtime).mode&0o077).toBe(0);
  expect(current(f.p).token).toBe("secret-fixture");
  expect((await f.request("settings.json",{},old)).status).toBe(412);
  expect(()=>applyCloudflare(f.p,old,{...previous,revision:1})).toThrow(Outdated);
  prepareCloudflare(f.p);
  expect(current(f.p).features).toEqual(["address","proxy","records","tunnel"]);
  expect(await (await f.request("settings.json")).text()).not.toContain("secret-fixture");
  expect((await f.request("settings.json",{token:""})).status).toBe(200);
  expect(current(f.p).token).toBe("secret-fixture");
  f.state.expected="default-fixture";
  expect((await f.request("settings.json",{useDeploymentToken:true})).status).toBe(200);
  expect(current(f.p).token).toBeNull();
  writeFileSync(f.p.key,randomBytes(32));
  expect(()=>prepareCloudflare(f.p)).toThrow("Cannot open saved");
 }finally{f.close()}
});
test("live DNS target changes protect active instances and mismatched offering revisions",async()=>{
 const f=fixture();
 try{
  const change={zone:other,suffix:"Sub.Other.org."};
  f.state.live=true;
  expect((await f.request("settings.json",change)).status).toBe(409);
  f.state.live=false;f.state.offer="example.org";
  expect((await f.request("settings.json",change)).status).toBe(409);
  expect(current(f.p).zone).toBe(zone);
  f.state.offer="sub.other.org";
  expect((await f.request("settings.json",change)).status).toBe(200);
  expect(current(f.p).suffix).toBe("sub.other.org");
  expect(current(f.p).zone).toBe(other);
 }finally{f.close()}
});
test("all Cloudflare API routes reject foreign origins, wrong CSRF and non-staff sessions",async()=>{
 const f=fixture();
 try{
  const app=createOperator(f.config,f.fetcher);
  const cookie=sealCookie(f.config,"__Secure-spitzli-operator-session",f.session,now()+60,"/operator").split(";")[0]!;
  for(const path of ["zones.json","test.json","settings.json"]){
   expect((await f.request(path,{},undefined,"invalid")).status).toBe(403);
   expect((await f.request(path,{},undefined,undefined,"https://other.invalid")).status).toBe(403);
   f.state.staff=false;
   expect((await app(new Request(base+path,{method:path==="settings.json"?"PUT":"POST",headers:{cookie,origin}}))).status).toBe(403);
   expect((await app(new Request(base+path))).status).toBe(303);
  }
  expect(f.state.upstream).toBe(0);
  expect(current(f.p).revision).toBe(0);
 }finally{f.close()}
});

test("Cloudflare rollback restores the old binding without publishing its secret",async()=>{
 const f=fixture();
 try{
  f.state.expected="temporary";
  expect((await f.request("settings.json",{token:"temporary",features:["address","proxy"]})).status).toBe(200);
  f.state.expected="default-fixture";
  const restored=await f.request("settings.json",{rollback:true});
  expect(restored.status).toBe(200);
  expect(await restored.text()).not.toContain("temporary");
  expect(current(f.p).features).toEqual(["address"]);
  expect(current(f.p).revision).toBe(2);
  expect(current(f.p).token).toBeNull();
 }finally{f.close()}
});
