import { readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { openValue, sealValue } from "../console/auth.js";
import { Outdated } from "./provider-settings.js";

export type StorePaths = {state:string;runtime:string;key:string};
export type Revision = {revision:number};
type Archive<T> = {current:T;previous?:T;expires:number};

function optional(path:string) {
  try {return readFileSync(path,"utf8")}catch(error){
    if((error as NodeJS.ErrnoException).code==="ENOENT")return;
    throw error;
  }
}
function atomic(file:string,body:string) {
  const tmp=file+"."+randomUUID();
  try {
    writeFileSync(tmp,body,{mode:0o600,flag:"wx",flush:true});
    renameSync(tmp,file);
  } finally {try {unlinkSync(tmp)}catch { /* renamed */ }}
}

// One writer per installation (Recreate). Every provider has its own AAD and
// runtime directory. The previous revision never enters the provider volume.
export function liveStore<T extends Revision>(p:StorePaths, audience:string, validate:(value:unknown)=>T) {
  function key() {
    const key=readFileSync(p.key);
    if(key.length!==32)throw new Error("Settings encryption key unavailable");
    return {key};
  }
  function archive() {
    const secret=key();
    const raw=optional(p.state);
    if(raw===undefined)return;
    const saved=openValue<Archive<T>>(secret,audience,raw,256*1024);
    if(!saved)throw new Error("Cannot open saved provider settings");
    // Previously Cloudflare stored a single document without an envelope.
    return {current:validate(saved.current??saved),previous:saved.previous};
  }
  function current() {
    return validate(JSON.parse(readFileSync(p.runtime,"utf8")));
  }
  return {
    current,
    previous() {
      const prior=archive()?.previous;
      if(!prior)return;
      // A removed release pin must never make the active settings unreadable.
      try {return validate(prior)}catch {return}
    },
    prepare(initial:()=>T) {
      const active=archive()?.current??validate(initial());
      atomic(p.runtime,JSON.stringify(active));
    },
    // When recovering a lost provider acknowledgment, never offer the
    // unconfirmed credentials as the next rollback target.
    commit(revision:number,update:unknown,keepPrevious=true) {
      const before=current();
      const next=validate(update);
      if(before.revision!==revision||next.revision!==revision+1||!Number.isSafeInteger(next.revision))throw new Outdated();
      const old=optional(p.state);
      const saved=archive();
      if(saved && saved.current.revision!==revision)throw new Outdated();
      const sealed=sealValue(key(),audience,{current:next,previous:keepPrevious?before:undefined},Number.MAX_SAFE_INTEGER);
      if(sealed.length>256*1024)throw new Error("Settings exceed storage limit");
      atomic(p.state,sealed);
      try {atomic(p.runtime,JSON.stringify(next))}
      catch(error) {
        if(old!==undefined)atomic(p.state,old);
        else unlinkSync(p.state);
        throw error;
      }
      return next;
    },
  };
}

export function installedPaths(id:"hetzner"|"dedicated-vm"|"stripe",root="/var/lib/provider-settings"):StorePaths {
  return {state:root+"/"+id+"-live.sealed",runtime:"/run/"+id+"-live/current.json",key:"/run/plugin-settings-key/key"};
}

// Some edges mark a compressed response weak. Compare the exact application
// revision after removing only the transport prefix. Never accept lists or '*'.
export function settingsMatch(request:Request) {
  const match=request.headers.get("if-match")??"";
  return /^W\/"(?:[0-9a-f]{64}|stripe-bootstrap-[0-9]+)"$/.test(match)?match.slice(2):match;
}
