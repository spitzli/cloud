import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { installedPaths,liveStore,type StorePaths } from "./live-store.js";
import { InvalidSetting,Outdated,paths,validate,values,type Values,type Paths } from "./provider-settings.js";
import type { Fetch } from "../console/auth.js";
import { makeCatalog } from "./hetzner-catalog.js";

export type Compute = "hetzner"|"dedicated-vm";
export const optionalFeatures=["power","resize","protection","backups","snapshots","volumes","firewall","metrics","catalog"];
export class ProbeFailed extends Error {}
type Document=Values & {revision:number};
function token(value:unknown){
  if(value===null)return null;
  if(typeof value!=="string"||!/^[!-~]{1,4096}$/.test(value))throw new InvalidSetting();
  return value;
}
function exact(v:Values,keys:string[]){
  if(Object.keys(v).some(k=>!keys.includes(k)))throw new InvalidSetting();
}
export function compute(id:Compute,p:Paths=paths,store:StorePaths=installedPaths(id,p.state)){
  const source=(dir:string)=>values(Bun.YAML.parse(readFileSync(join(dir,id+".yml"),"utf8")));
  const base=source(p.base);
  const normalize=(raw:unknown):Document=>{
    const v=values(raw);
    const rev=v.revision;
    if(typeof rev!=="number"||!Number.isSafeInteger(rev)||rev<0)throw new InvalidSetting();
    if(id==="hetzner"){
      exact(v,["revision","token","features","profiles","default_profile"]);
      const f=v.features;
      if(!Array.isArray(f)||f.some(k=>typeof k!=="string"||!optionalFeatures.includes(k))||new Set(f).size!==f.length)throw new InvalidSetting();
      const profiles=validate(id,{profiles:v.profiles,default_profile:v.default_profile},base);
      return {revision:rev,token:token(v.token),features:optionalFeatures.filter(k=>f.includes(k)),...profiles};
    }
    exact(v,["revision","health_path","bootstrap"]);
    const bootstrap=values(v.bootstrap);
    const {k3s_channel,helm_version,helm_sha256}=bootstrap;
    if(typeof k3s_channel!=="string"||!/^v\d{1,3}\.\d{1,3}(?:\.\d{1,4})?$/.test(k3s_channel)||
       typeof helm_version!=="string"||!/^v\d{1,3}\.\d{1,3}\.\d{1,4}$/.test(helm_version)||
       typeof helm_sha256!=="string"||!/^[a-f0-9]{64}$/.test(helm_sha256))throw new InvalidSetting();
    return {revision:rev,...validate(id,{health_path:v.health_path,bootstrap},{...base,bootstrap})};
  };
  const initial=(src:Values)=>normalize(id==="hetzner"?
    {revision:0,token:null,features:src.features??[],profiles:src.profiles,default_profile:src.default_profile}:
    {revision:0,health_path:src.health_path,bootstrap:src.bootstrap});
  const storage=liveStore(store,"spitzli/"+id+"-live/v1",normalize);
  const view=(doc:Document)=>{
    const {revision,token:secret,...settings}=doc;
    const info:Values=id==="hetzner"?{customToken:!!secret,firewallConfigured:!!base.firewall}:{compute:"hetzner",dns:"cloudflare"};
    const etag='"'+createHash("sha256").update(JSON.stringify([id,revision,settings,info])).digest("hex")+'"';
    return {revision,settings,active:settings,info,etag,pending:false,conflict:false,previousRevision:storage.previous()?.revision};
  };
  const credential=(doc:Document)=>token(doc.token)??readFileSync("/run/spitzli/vendor/hetzner-api","utf8").trim();
  async function check(fetcher:Fetch,doc:Document){
    if(id==="hetzner"){
      const key=credential(doc);
      const urls=["servers?per_page=1"];
      if(base.firewall){
        if(typeof base.firewall!=="number"||!Number.isSafeInteger(base.firewall)||base.firewall<1)throw new InvalidSetting();
        urls.push("firewalls/"+String(base.firewall));
      }else if(doc.token!==null)throw new ProbeFailed();
      for(const path of urls){
        const r=await fetcher("https://api.hetzner.cloud/v1/"+path,{headers:{authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(6000)});
        if(!r.ok)throw new ProbeFailed();
        const body=values(await r.json());
        if(path.startsWith("servers")?!Array.isArray(body.servers):String(values(body.firewall).id)!==String(base.firewall))throw new ProbeFailed();
      }
    }else{
      const response=await fetcher("http://127.0.0.1:8181/healthz",{redirect:"error",signal:AbortSignal.timeout(4500)});
      if(response.status!==204)throw new ProbeFailed();
      const boot=values(doc.bootstrap), original=values(base.bootstrap);
      if(boot.helm_version!==original.helm_version||boot.helm_sha256!==original.helm_sha256){
        const r=await fetcher("https://get.helm.sh/helm-"+String(boot.helm_version)+"-linux-amd64.tar.gz.sha256sum",{redirect:"error",signal:AbortSignal.timeout(8000)});
        if(!r.ok||(await r.text()).trim().split(/\s+/)[0]!==boot.helm_sha256)throw new ProbeFailed();
      }
    }
  }
  return {
    prepare:()=>storage.prepare(()=>initial(source(p.runtime))),
    snapshot:()=>view(storage.current()),
    credential:()=>credential(storage.current()),
    async update(fetcher:Fetch,etag:string,raw:unknown,action:string){
      const before=storage.current();
      if(view(before).etag!==etag)throw new Outdated();
      let next:Document;
      if(action==="rollback"){
        const previous=storage.previous();
        if(!previous)throw new Outdated();
        next={...previous,revision:before.revision+1};
      }else if(action==="reset"){
        next={...initial(base),revision:before.revision+1};
      }else{
        const changes=values(raw);
        if(id==="hetzner"){
          exact(changes,["token","useDeploymentToken","features","profiles","default_profile"]);
          const {token:newKey,useDeploymentToken,...settings}=changes;
          if((useDeploymentToken!==undefined&&typeof useDeploymentToken!=="boolean") ||
             (newKey!==undefined&&typeof newKey!=="string") || (newKey&&useDeploymentToken))throw new InvalidSetting();
          next=normalize({...before,...settings,token:useDeploymentToken?null:newKey||before.token,revision:before.revision+1});
        }else{
          exact(changes,["health_path","bootstrap"]);
          next=normalize({...before,...changes,revision:before.revision+1});
        }
      }
      await check(fetcher,next);
      if(action==="test")return view(before);
      const saved=view(storage.commit(before.revision,next));
      if(id==="hetzner")refreshCatalog();
      return saved;
    },
  };
}

function catalog(){return makeCatalog(()=>Promise.resolve(compute("hetzner").credential()))}
export let liveTypes=catalog();
function refreshCatalog(){liveTypes=catalog()}
