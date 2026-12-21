// Trusted local extension development only. No Core login or provider environment is inherited.
import {spawn,execFile} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {promisify} from "node:util";
import {setTimeout as delay} from "node:timers/promises";
import {createFileRegistry,fromBinary,fromJsonString,toBinary,toJsonString,type DescMethodUnary} from "@bufbuild/protobuf";
import {FileDescriptorSetSchema} from "@bufbuild/protobuf/wkt";
import {Code,ConnectError} from "@connectrpc/connect";
import {createGrpcTransport} from "@connectrpc/connect-node";
import {file_spitzli_cloud_v1_cloud} from "../../packages/providers/project-status/spitzli/cloud/v1/cloud_pb.js";
import type {Action,Entry} from "./organization.js";

const env = () => Object.fromEntries(["PATH","HOME","CARGO_HOME","RUSTUP_HOME","BUF_CACHE_DIR"]
  .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
const run=promisify(execFile);
const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");

function contract(cwd:string){
  const read=(name:string,limit:number)=>{
    const data=readFileSync(join(cwd,name));
    if(data.length>limit)throw Error("Oversized extension input: "+name);
    return data;
  };
  const manifest=Bun.YAML.parse(read("manifest.yml",32768).toString()) as Record<string,unknown>;
  const pkg=Bun.TOML.parse(read("provider/Cargo.toml",65536).toString()) as {package:{name:string}};
  const name=pkg.package.name;
  if(!/^[a-z][a-z0-9-]{0,78}-provider$/.test(name))throw Error("Expected a template provider crate");
  const bytes=read("descriptor.bin",262144);
  if(manifest.descriptor_sha256!==digest(bytes))throw Error("Descriptor does not match manifest. Run spitzli sdk generate.");
  const {file}=fromBinary(FileDescriptorSetSchema,bytes);
  const schema=file[0];
  const service=schema?.service[0];
  if(!schema||file.length!==1||!service||schema.service.length!==1||service.method.length!==1||
    schema.package!==manifest.namespace||!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*$/.test(schema.package))
    throw Error("Expected one versioned extension service with one read");
  const registry=createFileRegistry(schema,path=>path==="spitzli/cloud/v1/cloud.proto"?file_spitzli_cloud_v1_cloud:undefined);
  const method=registry.getService(schema.package+"."+service.name)?.methods[0];
  const field=method?.input.fields[0];
  if(!method||method.methodKind!=="unary"||method.input.fields.length!==1||field?.name!=="project"||
    field.fieldKind!=="message"||field.message.typeName!=="spitzli.cloud.v1.ProjectId"||
    manifest.rpc!=="/"+method.parent.typeName+"/"+method.name)
    throw Error("Expected a project-scoped unary extension RPC matching manifest.yml");
  const settings=typeof manifest.configuration==="string"?registry.getMessage(manifest.configuration):undefined;
  if(manifest.configuration!==undefined&&!settings)throw Error("Unknown extension configuration");
  const entry:Entry={id:"local-"+name.slice(0,-9),repo:"",kind:"project-read",commit:"",workflow:"none",tag:null,private:false,sdk:false};
  return {entry,name,method:method as DescMethodUnary,settings,file:schema.name};
}

export const extensionEntry=(cwd:string)=>contract(cwd).entry;

export async function nativeExtension(cwd:string,port:number){
  const {entry,name,method,settings,file}=contract(cwd);
  if(!/^[a-z0-9_/]+\.proto$/.test(file))throw Error("Expected a local plugin schema");
  const options={cwd,env:env(),timeout:300000,maxBuffer:8*1024*1024};
  const verified=await run("buf",["build","--as-file-descriptor-set","--exclude-imports","--exclude-source-info","--path","proto/"+file,"-o","-"],
    {...options,encoding:"buffer"}).catch(()=>{throw Error("Could not verify the plugin schema with Buf")});
  if(!verified.stdout.equals(readFileSync(join(cwd,"descriptor.bin"))))
    throw Error("Stale descriptor. Run spitzli sdk generate before retrying.");
  const built=await run("cargo",["build","--locked","-p",name,"--bin",name,"--message-format=json"],options)
    .catch(()=>{throw Error("Provider build failed. Run cargo build --locked in your plugin directory for diagnostics.")});
  const binary=built.stdout.split("\n").filter(Boolean).map(line=>JSON.parse(line) as {reason:string;executable?:string;target?:{name:string}})
    .find(row=>row.reason==="compiler-artifact"&&row.target?.name===name&&row.executable)?.executable;
  if(!binary)throw Error("No matching provider executable");
  const token=randomBytes(32).toString("hex");
  const address="127.0.0.1:"+port;
  const child=spawn(binary,[],{cwd,detached:true,env:{PROVIDER_LISTEN:address,PROVIDER_TOKEN:token},stdio:"ignore"});
  let closed=false;
  function close(){
    if(closed)return;
    closed=true;
    process.off("exit",close);
    if(child.pid){
      try{process.kill(-child.pid,"SIGTERM")}
      catch(e){if((e as NodeJS.ErrnoException).code!=="ESRCH")throw e}
    }
  }
  process.once("exit",close);
  child.once("exit",close);
  child.once("error",close);
  const transport=createGrpcTransport({baseUrl:"http://"+address,defaultTimeoutMs:5000,readMaxBytes:16384,writeMaxBytes:16384});
  async function invoke(input:Record<string,unknown>){
    if(closed)throw new ConnectError("Extension stopped",Code.Unavailable);
    const request={"x-request-id":randomBytes(16).toString("hex"),authorization:"Bearer "+token};
    const headers=new Headers(request);
    if(Object.keys(input).some(k=>k!=="settings"))throw new ConnectError("The host selects project 42",Code.InvalidArgument);
    if(input.settings!==undefined){
      if(!settings)throw new ConnectError("No configurable settings",Code.InvalidArgument);
      try{
        const data=toBinary(settings,fromJsonString(settings,JSON.stringify(input.settings)));
        if(data.length>4096)throw Error();
        headers.set("spitzli-extension-config-bin",Buffer.from(data).toString("base64"));
      }catch{throw new ConnectError("Invalid local extension settings",Code.InvalidArgument)}
    }
    try{
      const answer=await transport.unary(method,undefined,5000,headers,{project:{value:"42"}});
      const json=toJsonString(method.output,answer.message);
      if(json.includes(token))throw new ConnectError("Invalid data",Code.Internal);
      return JSON.parse(json) as unknown;
    }catch(error){throw new ConnectError("Extension read failed",ConnectError.from(error).code)}
  }
  try{
    // Do not swap an already working instance until a complete authenticated read succeeds.
    const end=Date.now()+12000;
    while(true){
      try{await invoke({});break}
      catch(error){
        if(closed||Date.now()>end||ConnectError.from(error).code!==Code.Unavailable)throw error;
        await delay(125);
      }
    }
    const sample=settings?.field.message?.fieldKind==="scalar"?{settings:{message:"Hello from the sandbox"}}:{};
    const actions:Record<string,Action>={[method.name]:{sample,run:invoke}};
    return {entry,actions,close};
  }catch{close();throw Error("The new extension did not answer a synthetic read for project 42.")}
}
