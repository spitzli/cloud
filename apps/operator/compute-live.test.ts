import { expect,test } from "bun:test";
import { mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync,statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compute, ProbeFailed } from "./compute-live.js";
import { Outdated,InvalidSetting } from "./provider-settings.js";
import type { Fetch } from "../console/auth.js";
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"live-compute-"));
  const p={base:dir,runtime:join(dir,"active"),state:dir};
  mkdirSync(p.runtime);
  const files=(id:string)=>({runtime:join(dir,id+".json"),state:join(dir,id+".sealed"),key:join(dir,"key")});
  writeFileSync(files("hetzner").key,randomBytes(32));
  const defaults={hetzner:{firewall:42,default_profile:"small",profiles:{small:{location:"fsn1",image:"ubuntu-24.04",server_type:"cx23"}}},
    "dedicated-vm":{health_path:"/healthz",bootstrap:{k3s_channel:"v1.35",helm_version:"v3.19.0",helm_sha256:"0".repeat(64)}}};
  for(const [id,doc] of Object.entries(defaults))for(const folder of [dir,p.runtime])writeFileSync(join(folder,id+".yml"),JSON.stringify(doc));
  const hz=compute("hetzner",p,files("hetzner"));
  const runner=compute("dedicated-vm",p,files("dedicated-vm"));
  hz.prepare();runner.prepare();
  return {hz,runner,files,close:()=>rmSync(dir,{recursive:true,force:true})};
}
test("Hetzner verifies the firewall binding and keeps one encrypted rollback revision",async()=>{
 const f=fixture();
 try{
  let denied=false;
  const fetcher:Fetch=(url,init)=>{
   expect(init?.redirect).toBe("error");
   expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer fixture-/);
   if(url==="https://api.hetzner.cloud/v1/servers?per_page=1")return Promise.resolve(Response.json({servers:[]}));
   expect(url).toBe("https://api.hetzner.cloud/v1/firewalls/42");
   return Promise.resolve(Response.json({firewall:{id:denied?19:42}}));
  };
  const {hz}=f, tag=hz.snapshot().etag;
  const first={token:"fixture-first",features:["catalog","resize"]};
  expect((await hz.update(fetcher,tag,first,"test")).revision).toBe(0);
  const initial=await hz.update(fetcher,tag,first,"save");
  expect(initial.revision).toBe(1);
  expect(JSON.stringify(initial)).not.toContain("fixture");
  expect(statSync(f.files("hetzner").runtime).mode&0o077).toBe(0);
  expect(readFileSync(f.files("hetzner").state,"utf8")).not.toContain("fixture");
  const second=await hz.update(fetcher,initial.etag,{token:"fixture-second"},"save");
  expect(hz.credential()).toBe("fixture-second");
  const rolled=await hz.update(fetcher,second.etag,{},"rollback");
  hz.prepare();
  expect(hz.credential()).toBe("fixture-first");
  expect(rolled.revision).toBe(3);
  expect(await hz.update(fetcher,tag,{},"save").catch((err:unknown)=>err)).toBeInstanceOf(Outdated);
  denied=true;
  expect(await hz.update(fetcher,rolled.etag,{token:"fixture-other"},"save").catch((err:unknown)=>err)).toBeInstanceOf(ProbeFailed);
  expect(hz.credential()).toBe("fixture-first");
 }finally{f.close()}
});
test("runner validation enforces an official checksum, bounded paths and reloadable state",async()=>{
 const f=fixture();
 try{
  const {runner}=f;
  const tag=runner.snapshot().etag;
  const fetcher:Fetch=url=>{
   if(url==="http://127.0.0.1:8181/healthz")return Promise.resolve(new Response(null,{status:204}));
   expect(url).toBe("https://get.helm.sh/helm-v3.19.1-linux-amd64.tar.gz.sha256sum");
   return Promise.resolve(new Response("a".repeat(64)+"  helm.tar.gz"));
  };
  const bootstrap={k3s_channel:"v1.36",helm_version:"v3.19.1",helm_sha256:"b".repeat(64)};
  expect(await runner.update(fetcher,tag,{bootstrap},"save").catch((err:unknown)=>err)).toBeInstanceOf(ProbeFailed);
  expect(await runner.update(fetcher,tag,{health_path:"//host"},"save").catch((err:unknown)=>err)).toBeInstanceOf(InvalidSetting);
  bootstrap.helm_sha256="a".repeat(64);
  const next=await runner.update(fetcher,tag,{health_path:"/ready",bootstrap},"save");
  runner.prepare();
  expect(runner.snapshot().active).toEqual({health_path:"/ready",bootstrap});
  expect((await runner.update(fetcher,next.etag,{},"rollback")).active.health_path).toBe("/healthz");
 } finally {f.close()}
});

test("only a single exact revision token is normalized after CDN compression",async()=>{
 const {settingsMatch}=await import("./live-store.js");
 const match=(tag:string)=>settingsMatch(new Request("https://example.eu",{headers:{"if-match":tag}}));
 for(const rev of ['"stripe-bootstrap-2"','"'+ "a".repeat(64)+'"']){
   expect(match("W/"+rev)).toBe(rev);
   expect(match(rev)).toBe(rev);
   expect(match("W/"+rev+", *")).not.toBe(rev);
   expect(match("*")).not.toBe(rev);
 }
});
