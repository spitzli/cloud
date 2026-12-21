import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const providers = ["hetzner", "cloudflare", "dedicated-vm"] as const;
export type Infrastructure = typeof providers[number];
export type Values = Record<string, unknown>;
export type Paths = { base:string; runtime:string; state:string };
export const paths:Paths = {base:"/etc/spitzli", runtime:"/run/provider-config", state:"/var/lib/provider-settings"};
const digest = (v:unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const profileLimit = 32;
export const locations = ["fsn1","nbg1","hel1"];
export const capabilities = ["address","proxy","records"];
const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export class InvalidSetting extends Error {}
export class Outdated extends Error {}
function valid(ok:unknown):asserts ok { if(!ok) throw new InvalidSetting(); }
export function values(raw:unknown):Values {
  valid(raw && typeof raw==="object"&&!Array.isArray(raw));
  return raw as Values;
}
function exact(v:Values,keys:string[]) {
  valid(Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k)));
}
function string(v:unknown,pattern:RegExp):string {
  valid(typeof v==="string" && pattern.test(v));
  return v;
}

// Only this projection can be changed. Paths, credentials, addresses, ownership,
// network bindings and provider transports always come from the deployment.
export function validate(provider:Infrastructure, raw:unknown, base:Values):Values {
  const v=values(raw);
  if(provider==="hetzner"){
    exact(v,["profiles","default_profile"]);
    const baseline=values(base.profiles);
    const profiles=values(v.profiles);
    const names=Object.keys(profiles).sort();
    valid(names.length>0 && names.length<=profileLimit && Object.keys(baseline).every(k=>Object.hasOwn(profiles,k)));
    const selected=string(v.default_profile,label);
    valid(names.includes(selected));
    const permittedImages=Object.values(baseline).map(p=>values(p).image);
    return {default_profile:selected, profiles:Object.fromEntries(names.map(name=>{
      valid(label.test(name) && !["constructor","prototype"].includes(name));
      const p=values(profiles[name]);
      exact(p,["server_type","location","image"]);
      const server_type=string(p.server_type,label);
      const location=string(p.location,label);
      const image=string(p.image,/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
      valid(locations.includes(location)&&permittedImages.includes(image));
      return [name,{server_type,location,image}];
    }))};
  }
  if(provider==="cloudflare"){
    exact(v,["features"]);
    const features=v.features;
    valid(Array.isArray(features)&&features.includes("address")&&features.every(k=>typeof k==="string"&&capabilities.includes(k))&&new Set(features).size===features.length);
    return {features:capabilities.filter(k=>features.includes(k))};
  }
  exact(v,["health_path","bootstrap"]);
  const health_path=string(v.health_path,/^\/[a-zA-Z0-9/._~-]{0,255}$/);
  valid(!health_path.includes("//")&&!health_path.split("/").some(part=>part==="."||part===".."));
  const bootstrap=values(v.bootstrap);
  // Executable downloads must keep the deployment's approved version and checksum.
  exact(bootstrap,["k3s_channel","helm_version","helm_sha256"]);
  const original=values(base.bootstrap);
  valid(Object.entries(bootstrap).every(([k,x])=>x===original[k]));
  return {health_path,bootstrap:{k3s_channel:original.k3s_channel,helm_version:original.helm_version,helm_sha256:original.helm_sha256}};
}

function projection(id:Infrastructure,v:Values,base:Values) {
  switch(id) {
    case "hetzner":return validate(id,{profiles:v.profiles,default_profile:v.default_profile},base);
    case "cloudflare":return validate(id,{features:v.features},base);
    case "dedicated-vm":return validate(id,{health_path:v.health_path,bootstrap:v.bootstrap},base);
  }
}
function source(id:Infrastructure,dir:string) {
  return values(Bun.YAML.parse(readFileSync(join(dir,id+".yml"),"utf8")));
}
function file(id:Infrastructure,p:Paths) {return join(p.state,id+".json")}
function desired(id:Infrastructure,p:Paths,base:Values) {
  const defaults=projection(id,base,base);
  let raw:string;
  try {raw=readFileSync(file(id,p),"utf8")} catch(error) {
    if((error as NodeJS.ErrnoException).code==="ENOENT") return {revision:0,settings:defaults,conflict:false};
    throw error;
  }
  const doc=values(JSON.parse(raw));
  const revision=doc.revision;
  valid(Number.isSafeInteger(revision)&&Number(revision)>0);
  const conflict=doc.base!==digest(base);
  return {revision:Number(revision),settings:conflict?defaults:validate(id,doc.settings,base),conflict};
}

export function snapshot(id:Infrastructure,p:Paths) {
  const base=source(id,p.base);
  const active=projection(id,source(id,p.runtime),base);
  const state=desired(id,p,base);
  const info:Values = id==="cloudflare" ? {suffix:base.suffix,zoneConfigured:!!base.zone}
    : id==="hetzner"?{firewallConfigured:!!base.firewall}: {compute:"hetzner",dns:"cloudflare"};
  return {...state,active,info,pending:digest(active)!==digest(state.settings),
    etag:'"'+digest([id,digest(base),state,active])+'"'};
}

// The management deployment runs one writer with a Recreate strategy. All
// operations between the fresh revision check and rename are synchronous.
export function save(id:Infrastructure,p:Paths,etag:string,settings:unknown,reset=false) {
  const current=snapshot(id,p);
  if(current.etag!==etag || (current.conflict&&!reset))throw new Outdated();
  const base=source(id,p.base);
  const next=reset?projection(id,base,base):validate(id,settings,base);
  valid(Number.isSafeInteger(current.revision+1));
  const tmp=file(id,p)+"."+randomUUID();
  try {
    writeFileSync(tmp,JSON.stringify({revision:current.revision+1,base:digest(base),settings:next}),{flag:"wx",mode:0o600,flush:true});
    renameSync(tmp,file(id,p));
  } finally {try {unlinkSync(tmp)} catch { /* renamed */ }}
  return snapshot(id,p);
}
export function prepare(p:Paths) {
  for(const id of providers){
    const base=source(id,p.base);
    const state=desired(id,p,base);
    if(state.conflict) console.warn(JSON.stringify({event:"provider_override_stale",provider:id}));
    writeFileSync(join(p.runtime,id+".yml"),JSON.stringify({...base,...state.settings}),{mode:0o600});
  }
}
