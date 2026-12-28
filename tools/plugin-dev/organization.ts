import {createHash} from "node:crypto";
import {existsSync, readFileSync} from "node:fs";
import {Code, ConnectError} from "@connectrpc/connect";
import {services, type PluginId} from "@spitzli/sandbox";
import publicRepos from "../../sdk/organization.json" with {type:"json"};
import {localPage as legacy} from "./legacy.js";
import {localPage as adapters} from "./domains.js";
import {localPage as standalone} from "./standalone.js";

type Repository = typeof publicRepos[number];
type Row = Record<string,unknown>;
export type Action = {sample:Row;run:(data:Row)=>unknown};
export type Entry = {id:string; repo:string; kind:string; commit:string; workflow:string; tag:string|null; private:boolean; sdk:boolean; release?:{version:string;lockfileReview:boolean}};
export const isSDK=(id:string):id is PluginId=>Object.hasOwn(services,id);

function parseLocal(data:unknown):Repository[] {
  if(!Array.isArray(data))throw Error("Invalid local inventory");
  return data.map((item:unknown)=>{
    const row=item as Repository;
    if(!row||!/^([a-z][a-z0-9-]{0,62})$/.test(row.name)||!/^([0-9a-f]{40})$/.test(row.commit)
        ||!["archived","plugin","tooling"].includes(row.role)||!["project-read","content","service","unknown"].includes(row.kind)
        || !["none","ci","tag-gated","dispatch"].includes(row.workflow)||!(row.tag===null||/^v[0-9]+\.[0-9]+\.[0-9]+[-a-zA-Z0-9.]*$/.test(row.tag)))throw Error("Invalid local repository");
    return {name:row.name,role:row.role,kind:row.kind,workflow:row.workflow,commit:row.commit,tag:row.tag,aliases:[],branch:"main"};
  });
}

export function inventory(file=new URL("../../.sandbox/private-repos.json",import.meta.url)) {
  const local=existsSync(file)?parseLocal(JSON.parse(readFileSync(file,"utf8"))):[];
  const result=new Map<string,Entry>();
  const index=new URL("../../.sandbox/releases/inventory.json",import.meta.url);
  const versions=new Map<string,{version:string;lockfileReview:boolean}>();
  if(existsSync(index)){
    const info=JSON.parse(readFileSync(index,"utf8")) as {repository:string;tree:string;version:string;lockfileReview:boolean}[];
    for(const entry of info){
      if(/^\d+\.\d+\.\d+([-a-zA-Z0-9.]*)$/.test(entry.version))
        versions.set(entry.repository+"@"+entry.tree,{version:entry.version,lockfileReview:entry.lockfileReview===true});
    }
  }
  for(const entry of [...publicRepos,...local]){
    if(entry.role!=="plugin")continue;
    for(const id of [entry.name,...entry.aliases]){
      if(result.has(id))throw Error("Duplicate plugin in organization inventory");
      result.set(id,{id,repo:entry.name,kind:entry.kind,commit:entry.commit,workflow:entry.workflow,tag:entry.tag,
        private:local.includes(entry),sdk:isSDK(id),release:versions.get(entry.name+"@"+entry.commit)});
    }
  }
  for(const id of Object.keys(services)){
    if(!result.has(id))result.set(id,{id,repo:"",kind:"contract",commit:"",workflow:"none",tag:null,private:false,sdk:true});
  }
  return result;
}

export function actionPage(entry:Entry, scenario:string, project:string):Record<string,Action> {
  const {kind,id}=entry;
  const page=legacy(id,scenario)??adapters(id,scenario)??standalone(id,scenario);
  if(page)return page.actions;
  if(kind==="project-read")return {
    Read:{sample:{},run:()=>({project,notice:scenario==="empty"?"":"Example notice",severity:"SEVERITY_INFO"})},
  };
  if(kind!=="content")return {};
  const seen=new Map<string,{id:string;name:string;status:string}>();
  let upload: {size:number;hash:string;bytes:Buffer}|undefined;
  let content = scenario==="empty"?"{}":'{"title":"Example page"}';
  const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
  const demo=Buffer.from('{"title":"Draft"}');
  const items = scenario==="empty"?[]:[{id:"1",name:"Example site",status:"ready"}];
  return {
    "cms.instances":{sample:{},run:()=>({items})},
    "cms.status":{sample:{provisioning_id:"1"},run:({provisioning_id})=>{
      const site=items.find(r=>r.id===provisioning_id);
      if(!site)throw new ConnectError("Unknown site",Code.NotFound);
      return site;
    }},
    "cms.read":{sample:{path:"/pages/demo"},run:({path})=>{
      if(path!=="/pages/demo")throw new ConnectError("Unknown page",Code.NotFound);
      return JSON.parse(content) as unknown;
    }},
    "cms.write":{sample:{op:"begin",kind:"json",size:demo.length,sha256:hash(demo)},run:({op,kind,size,sha256,transfer,offset,data})=>{
      if(scenario==="read-only")throw new ConnectError("Read only",Code.PermissionDenied);
      if(op==="begin"&&kind==="json"&&typeof size==="number"&&Number.isSafeInteger(size)&&size>0&&size<=16384&&typeof sha256==="string"&&/^[a-f0-9]{64}$/.test(sha256)){
        upload={size,hash:sha256,bytes:Buffer.alloc(0)};
        return {transfer:"demo",example:{op:"append",transfer:"demo",offset:0,data:demo.toString("base64")}};
      }
      if(!upload||transfer!=="demo")throw new ConnectError("Begin a demo transfer first",Code.FailedPrecondition);
      if(op==="append"&&offset===upload.bytes.length&&typeof data==="string"){
        const bytes=Buffer.from(data,"base64");
        if(bytes.toString("base64")===data&&bytes.length+upload.bytes.length<=upload.size){
          upload.bytes=Buffer.concat([upload.bytes,bytes]);
          return {offset:upload.bytes.length,example:{op:"commit",transfer:"demo"}};
        }
      }
      if(op==="commit"&&upload.bytes.length===upload.size&&upload.hash===hash(upload.bytes)){
        const value=JSON.parse(upload.bytes.toString("utf8")) as {title?:unknown};
        if(typeof value?.title==="string"&&value.title.length<=160){
          content=JSON.stringify({title:value.title});
          upload=undefined;
          return {saved:true};
        }
      }
      throw new ConnectError("Invalid fixture transfer",Code.InvalidArgument);
    }},
    "cms.create":{sample:{name:"New site",request_id:"demo-request"},run:({name,request_id})=>{
      if(scenario==="read-only")throw new ConnectError("Read only",Code.PermissionDenied);
      if(typeof name!=="string"||!name.trim()||name.length>160)throw new ConnectError("Invalid name",Code.InvalidArgument);
      if(typeof request_id!=="string"||!request_id||request_id.length>128)throw new ConnectError("Invalid request ID",Code.InvalidArgument);
      const old=seen.get(request_id);
      if(old&&old.name!==name)throw new ConnectError("Request already used",Code.AlreadyExists);
      if(old)return old;
      const site={id:String(items.length+1),name,status:"ready"};
      seen.set(request_id,site);
      items.push(site);
      return site;
    }},
  };
}
