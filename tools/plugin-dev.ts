import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {createServer as createH2Server} from "node:http2";
import {resolve} from "node:path";
import {createServer as reserve} from "node:net";
import {parseArgs} from "node:util";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {connectNodeAdapter} from "@connectrpc/connect-node";
import {Code,ConnectError} from "@connectrpc/connect";
import * as initialGraph from "./plugin-dev/runtime.js";
import {watchDevelopment,applies,Updates,type Graph,type Fixture} from "./plugin-dev/watch.js";
import {assets} from "./plugin-dev/workbench.js";
import {starter} from "./plugin-dev/starter.js";
import {controlSocket} from "./plugin-dev/control.js";
import {startLab} from "./plugin-dev/lab.js";
import {regenerate} from "./plugin-dev/generate.mjs";
import {extensionEntry,nativeExtension} from "./plugin-dev/extension.js";
import {nativeHetzner} from "./hetzner-sandbox/bridge.js";
import {inventory,type Action} from "./plugin-dev/organization.js";

const {values} = parseArgs({options:{
  lab:{type:"string"},"extension-dir":{type:"string"},"project-dir":{type:"string"},watch:{type:"boolean"},ui:{type:"boolean"},"ui-port":{type:"string"},fixture:{type:"string"},"native-source":{type:"string"},
  scope:{type:"string",default:"operator"},plugins:{type:"string"},scenario:{type:"string",default:"populated"},
  port:{type:"string",default:"0"},origin:{type:"string"},native:{type:"boolean"},list:{type:"boolean"},help:{type:"boolean"},all:{type:"boolean"},
}});
const extension=values["extension-dir"]?resolve(values["extension-dir"]):undefined;
if(extension){
  if(values.lab||values.ui||values.all||values.plugins||values.fixture||values["native-source"]||values["project-dir"]||
    (values.scope!=="operator"&&values.scope!=="project:42"))throw Error("Local Rust extensions use a dedicated workbench for project 42.");
  values.scope="project:42";
  values.native=true;
}
const project=values["project-dir"]?resolve(values["project-dir"]):undefined;
if(project&&(!values.ui||values.lab))throw Error("--project-dir requires --ui, without --lab");
const source=values["native-source"]?resolve(values["native-source"]):undefined;
if(values.lab){
  if(values.all||values.plugins||values.fixture||source||values.native)throw Error("--lab takes one SDK ID");
  values.plugins=values.lab;
  values.ui=true;
}
let fixture=values.fixture?resolve(values.fixture):undefined;
if(source)values.native=true;
if(values.ui&&!project&&!values.native&&!values.plugins&&!fixture)values.all=true;
const watching=Boolean(values.watch||values.ui||source||fixture);
const local=extension?extensionEntry(extension):undefined;
const catalog=local?new Map([[local.id,local]]):inventory();
if(values.help||values.list){
  console.log(values.list ? [...catalog.keys()].sort().join("\n") :
    `bun run dev                         Start Svelte HMR and the complete workbench
bun run plugin:lab stripe           Create or reopen a typed fixture and Svelte component
bun run plugin:watch --plugins ID   Watch one plugin or a comma-separated group
bun run plugin:dev --list           Show available IDs

--all                     Separate state and ports per plugin
--plugins ID[,ID]         Share one server, log and reset across these plugins
--scenario NAME           Start with a chosen fixture state
--scope project:42        Select operator, project:ID or account:ID
--port PORT               Pin the Connect port (default: free loopback port)
--origin URL              Allow one local UI origin for Connect
--watch                   Rebuild panel, SDKs and local handlers on save
--ui [--ui-port PORT]     Also launch the Svelte lab on IPv4 loopback
--extension-dir DIR       Run a local Rust template read as project 42
--project-dir DIR         Run a trusted external SvelteKit checkout with --ui
--fixture FILE            Load a trusted local defineSandbox module for one SDK
--native                  Use the pinned Rust Hetzner provider and simulated upstream
--native-source DIR       Build and watch trusted Hetzner sources instead`);
  process.exit(0);
}
const [kind,id,extra]=values.scope.split(":");
if(extra!==undefined || (kind==="operator"?id!==undefined:!id||!["account","project"].includes(kind!)||!/^[1-9][0-9]{0,18}$/.test(id)))
  throw Error("Scope must be operator, project:ID or account:ID");
const scope=kind==="account"?{kind,id} as const:kind==="project"?{kind,id:id!} as const:{kind:"operator"} as const;
if(values.all&&(values.plugins||values.native))throw Error("Choose --all or one server configuration");
const plugins=values.all?["hetzner",...[...catalog.keys()].filter(k=>k!=="hetzner")]:(values.plugins??local?.id??"hetzner").split(",");
if(new Set(plugins).size!==plugins.length||plugins.some(k=>!catalog.has(k)))throw Error("Unknown or duplicate plugin. Use --list.");
const entries=plugins.map(k=>catalog.get(k)!);
const port=Number(values.port);
async function extensionPort(){
  const socket=reserve();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const a=socket.address();
  if(!a||typeof a==="string")throw Error("Expected loopback address");
  await new Promise<void>(done=>socket.close(()=>done()));
  return a.port;
}
if(values.ui&&values.origin)throw Error("--ui selects its own origin. Use --watch --origin for an external UI.");
if(values["ui-port"]&&!values.ui)throw Error("--ui-port requires --ui");
const uiPort=values["ui-port"]===undefined?undefined:Number(values["ui-port"]);
if(uiPort!==undefined&&(!Number.isInteger(uiPort)||uiPort<1||uiPort>65535||uiPort===port))
  throw Error("Select a different UI port between 1 and 65535");
let allowed=values.origin;
if(!Number.isInteger(port)||port<0||port>65535)throw Error("Invalid port");
if(allowed && (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(allowed)||new URL(allowed).origin!==allowed))
  throw Error("Use one explicit local development origin");
if(values.native&&!extension && plugins.join()!=="hetzner")throw Error("Native mode supports only Hetzner");
if(fixture&&(plugins.length!==1||values.native))throw Error("--fixture requires one mock plugin");
let ui:string|undefined;
if(values.ui&&!project&&!values.lab&&!plugins.includes("hetzner"))throw Error("The included UI uses Hetzner. Include hetzner in --plugins or use plugin:watch with your own frontend.");
let graph:Graph=initialGraph;
let definitions:Fixture;
let files:Awaited<ReturnType<typeof assets>>;
let watcher:Awaited<ReturnType<typeof watchDevelopment>>|undefined;
let stopLab:(()=>void)|undefined;
let stopControl:(()=>void)|undefined;
let closing=false;
const mode=values.native?"native":"mock";
const nativeScenarios=["populated","empty","lost-create"];
const actionScenarios=["populated","empty","read-only","offline","permission-denied","rate-limited","slow"];
type Event={method:string;code:number;durationMs:number};
async function make(ids:string[],scenario:string,candidate=graph,custom=definitions){
  const {createSandbox,actionPage,isSDK,VirtualMachines,defineSandbox}=candidate;
  if(custom){
    const definition=custom[0]!;
    if(definition.id!==ids[0]||!isSDK(definition.id)||!candidate.services[definition.id].some(s=>s.typeName===definition.service.typeName))
      throw Error("The fixture ID and service must match the selected SDK.");
  }
  const events:Event[]=[];
  function onCall(event:Event){events.push(event);if(events.length>50)events.shift()}
  const sdk=ids.filter(isSDK);
  const pages=new Map(ids.map(key=>[key,actionPage(catalog.get(key)!,scenario,scope.id??"42")]));
  if(extension){
    const instance=await nativeExtension(extension,await extensionPort());
    if(instance.entry.id!==initial||!actionScenarios.includes(scenario)){
      instance.close();
      throw Error("Restart after changing the local extension identity or scenario.");
    }
    pages.set(initial,instance.actions);
    return {handle:undefined,events,onCall,pages,close:instance.close,scenario,scenarios:actionScenarios,methods:[] as string[]};
  }
  const native=values.native ? await nativeHetzner(scenario,source,VirtualMachines) : undefined;
  try {
    const sandbox=sdk.length?createSandbox({
      ...(native ? {definitions:[defineSandbox({id:"hetzner",service:VirtualMachines,scenarios:nativeScenarios,create:()=>native.implementation})]} : custom?{definitions:custom}:{plugins:sdk}),
      scenario,scope,onCall,
    }):undefined;
    const scenarios=sandbox?.scenarios??actionScenarios;
    if(!scenarios.includes(scenario))throw Error("Unsupported scenario");
    const handle=sandbox?connectNodeAdapter({routes:sandbox.routes,readMaxBytes:1_048_576,writeMaxBytes:4_194_304,maxTimeoutMs:30_000}):undefined;
    return {handle,events,onCall,pages,close:()=>native?.close(),scenario,scenarios,methods:sandbox?.methods??[]};
  }catch(error){native?.close();throw error}
}
type Runtime=Awaited<ReturnType<typeof make>>;
type Group={updates:Updates;ids:string[];current:Runtime;resetting:boolean;grpc?:ReturnType<typeof createH2Server>;address?:string};
const groups=new Map<string,Group>();
const initial=plugins[0]!;
const update:Parameters<typeof watchDevelopment>[0]["update"]=async(kind,paths,load)=>{
  const selected=[...new Set(groups.values())].filter(g=>
    kind==="mock"?!values.native&&applies(g.ids,paths):kind!=="native"||values.native);
  if(!selected.length||closing)return;
  while(selected.some(g=>g.resetting)&&!closing)await delay(50);
  if(closing)return;
  const recreate=kind!=="panel";
  for(const g of selected){
    if(recreate)g.resetting=true;
    g.updates.send(kind,"building");
  }
  const replacements=new Map<Group,Runtime>();
  try{
    const next=kind==="mock"||kind==="sdk"?await load():{graph,definitions};
    const nextFiles=kind==="panel"||kind==="sdk"?await assets(watching,ui):files;
    if(recreate)for(const g of selected){
      if(closing)return;
      replacements.set(g,await make(g.ids,g.current.scenario,next.graph,next.definitions));
    }
    if(closing)return;
    for(const [g,runtime] of replacements){
      const previous=g.current;
      g.current=runtime;
      previous.close();
    }
    replacements.clear();
    graph=next.graph;
    definitions=next.definitions;
    files=nextFiles;
    for(const g of selected)g.updates.send(kind,"ready");
    console.log("[watch]",kind,"ready",recreate?"· refreshed "+selected.length+" group(s)":"· data preserved");
  }catch(error){
    for(const g of selected)g.updates.send(kind,"error","Build failed. Check the terminal. The previous version is still running.");
    throw error;
  }finally{
    for(const runtime of replacements.values())runtime.close();
    if(recreate)for(const g of selected)g.resetting=false;
  }
};
async function invoke(req:IncomingMessage,res:ServerResponse,state:Runtime,action:Action,name:string){
  const started=Date.now();
  let code=0;
  try {
    if(scope.kind==="account"||state.scenario==="permission-denied")throw new ConnectError("Denied",Code.PermissionDenied);
    if(state.scenario==="offline")throw new ConnectError("Offline",Code.Unavailable);
    if(state.scenario==="rate-limited")throw new ConnectError("Rate limited",Code.ResourceExhausted);
    const chunks:Buffer[]=[];
    let size=0;
    for await(const part of req as AsyncIterable<Buffer>){
      if((size+=part.length)>32768)throw new ConnectError("Too large",Code.InvalidArgument);
      chunks.push(part);
    }
    const input:unknown=JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if(!input||typeof input!=="object"||Array.isArray(input))throw new ConnectError("Expected object",Code.InvalidArgument);
    if(state.scenario==="slow")await delay(3000);
    if(res.destroyed)return;
    const value=await Promise.resolve(action.run(input as Record<string,unknown>));
    res.end(JSON.stringify(value));
  }catch(error){
    code=error instanceof ConnectError?error.code:Code.InvalidArgument;
    res.statusCode=({[Code.PermissionDenied]:403,[Code.NotFound]:404,[Code.Unavailable]:503,[Code.ResourceExhausted]:429} as Record<number,number>)[code]??400;
    res.end(JSON.stringify({code,message:error instanceof ConnectError?error.rawMessage:"Invalid fixture request"}));
  }finally{state.onCall({method:name,code,durationMs:Date.now()-started})}
}
// A CLI-wide reset is one transaction. Build every candidate while requests
// continue to use the previous instances, then switch all listeners together.
async function reset(targets:Group[],scenario?:string) {
  if(targets.some(g=>g.resetting))return 409;
  if(scenario!==undefined&&targets.some(g=>!g.current.scenarios.includes(scenario)))return 400;
  const replacements=new Map<Group,Runtime>();
  for(const g of targets)g.resetting=true;
  try {
    for(const g of targets){
      if(closing)return 503;
      replacements.set(g,await make(g.ids,scenario??g.current.scenario));
    }
    if(closing)return 503;
    const previous=targets.map(g=>g.current);
    for(const [g,next] of replacements)g.current=next;
    replacements.clear();
    for(const instance of previous)instance.close();
    for(const g of targets)g.updates.send("scenario","ready");
    return 200;
  }catch{return 503}
  finally{
    for(const next of replacements.values())next.close();
    for(const g of targets)g.resetting=false;
  }
}
async function handleWeb(req:IncomingMessage,res:ServerResponse){
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options","nosniff");
  const origin=req.headers.origin;
  const local="http://127.0.0.1:"+req.socket.localPort;
  // Loopback cookies are shared across ports. Discard them before dispatch,
  // including before Connect builds the headers exposed to local fixtures.
  delete req.headers.cookie;
  if(req.headers.host!==local.slice(7)||req.headers.authorization!==undefined||
     (origin && origin!==local && origin!==allowed)){res.writeHead(403).end();return}
  const url=new URL(req.url??"/",local);
  if(url.origin!==local){res.writeHead(400).end();return}
  const match=/^\/p\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
  const key=match?.[1]??initial;
  const path=match?.[2]??url.pathname;
  const group=groups.get(key);
  if(!group){res.writeHead(404).end();return}
  const {current}=group;
  if(path==="/__sandbox"||path.startsWith("/__actions/")){
    if(origin && origin!==local){res.writeHead(403).end();return}
    res.setHeader("content-type","application/json");
    if(path.startsWith("/__actions/")){
      const name=path.slice(11);
      const page=current.pages.get(key)!;
      if(!Object.hasOwn(page,name)){res.writeHead(404).end();return}
      if(req.method!=="POST"||req.headers["x-sandbox-action"]!=="invoke"||req.headers["content-type"]!=="application/json"){res.writeHead(403).end();return}
      await invoke(req,res,current,page[name]!,name);
      return;
    }
    if(req.method==="POST"){
      const scenario=url.searchParams.get("scenario");
      if(req.headers["x-sandbox-action"]!=="reset"||!scenario){res.writeHead(400).end();return}
      const status=await reset([group],scenario);
      if(status!==200){res.writeHead(status).end();return}
    }else if(req.method!=="GET"){res.writeHead(405).end();return}
    const {scenario,scenarios,methods,events,pages}=group.current;
    const actions=Object.entries(pages.get(key)!).map(([name,data])=>({name,sample:data.sample}));
    res.end(JSON.stringify(url.searchParams.has("events")?{events}:{key,entries,plugins:group.ids,mode,scope,scenario,scenarios,methods,events,actions,grpc:group.address}));
    return;
  }
  if(origin===allowed && allowed){
    res.setHeader("Access-Control-Allow-Origin",allowed);
    res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers","Content-Type,Connect-Protocol-Version,Connect-Timeout-Ms,X-User-Agent,X-Grpc-Web,Grpc-Timeout,X-Request-Id,Connect-Accept-Encoding,Connect-Content-Encoding,Grpc-Encoding,Grpc-Accept-Encoding");
    res.setHeader("Access-Control-Expose-Headers","Grpc-Status,Grpc-Message,Grpc-Status-Details-Bin");
    res.setHeader("Vary","Origin");
  }
  if(watching&&req.method==="GET"&&path==="/__watch"){
    group.updates.subscribe(res);
    return;
  }
  if(req.method==="OPTIONS"){res.writeHead(204).end();return}
  if(!match&&req.method==="GET" && (path==="/"||path==="/panel.js")){
    res.writeHead(200,{"content-type":path==="/"?"text/html;charset=utf-8":"text/javascript"}).end(path==="/"?files.panel:files.script);
    return;
  }
  if(req.method!=="POST"){res.writeHead(405).end();return}
  if(!current.handle|| (match&&(!graph.isSDK(key)||!graph.services[key].some(s=>s.methods.some(m=>path==="/"+s.typeName+"/"+m.name))))) {
    res.writeHead(404).end();return;
  }
  req.url=path+url.search;
  current.handle(req,res);
}
const web=createServer((req,res)=>{
  if(!files){res.writeHead(503).end();return}
  void handleWeb(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});
});
function close(){
  if(closing)return;
  closing=true;
  stopControl?.();
  stopLab?.();
  void watcher?.close();
  for(const g of new Set(groups.values())){g.updates.close();g.current.close();g.grpc?.close()}
  web.close();
  setTimeout(()=>process.exit(process.exitCode?1:0),1000).unref();
}
process.once("SIGTERM",close);
process.once("SIGINT",close);
async function listen(server:typeof web|ReturnType<typeof createH2Server>,p:number){
  server.listen(p,"127.0.0.1");
  await once(server,"listening");
  const a=server.address();
  if(!a||typeof a==="string")throw Error("Missing local address");
  return "http://127.0.0.1:"+a.port;
}
try{
  let stale=false;
  if(watching){
    try{if(!extension&&!project)await regenerate()}
    catch(error){
      stale=true;
      console.error("[watch] Starting with the existing SDK files.",error instanceof Error?error.message:"Generation failed");
    }
    if(values.lab)fixture=await starter(values.lab);
    watcher=await watchDevelopment({source,fixture,extension,native:!!values.native,update});
    ({graph,definitions}=await watcher.load());
  }
  const origin=await listen(web,port);
  if(values.ui){
    const lab=await startLab(origin,uiPort,values.lab,()=>{process.exitCode=1;close()},project);
    stopLab=lab.stop;
    allowed=lab.origin;
    ui=lab.origin+(project?"/":values.lab?"/lab/preview":"/lab");
  }
  for(const ids of values.all?plugins.map(k=>[k]):[plugins]){
    const group:Group={ids,updates:new Updates(),current:await make(ids,values.scenario),resetting:false};
    if(stale)group.updates.send("sdk","error","Using existing SDKs. Check the terminal.");
    for(const key of ids)groups.set(key,group);
    if(group.current.handle){
      group.grpc=createH2Server((req,res)=>{
        if(req.headers.authorization||req.headers.cookie||req.headers.origin){res.writeHead(403).end();return}
        group.current.handle!(req,res);
      });
      group.address=await listen(group.grpc,0);
    }
  }
  files=await assets(watching,ui);
  if(fixture)console.log("  Fixture     "+fixture);
  if(process.env.SPITZLI_DEV_SOCKET){
    stopControl=await controlSocket(process.env.SPITZLI_DEV_SOCKET,async command=>{
      const plugin=command.plugin??initial;
      const group=groups.get(plugin);
      if(!group)return {ok:false,error:"Unknown plugin"};
      if(command.action==="reset"){
        const targets=command.plugin?[group]:[...new Set(groups.values())];
        const status=await reset(targets,command.scenario);
        if(status!==200)return {ok:false,error:status===409?"Sandbox is rebuilding":
          status===400?"Unsupported scenario for selected plugins":"Reset failed"};
      }
      return {ok:true,version:1,pid:process.pid,running:command.action!=="stop",origin,connect:origin+"/p/"+plugin,grpc:group.address??null,
        ui:ui??null,mode,watching,plugin,plugins,count:plugins.length,group:group.ids,
        scenario:group.current.scenario,scenarios:group.current.scenarios};
    },close);
  }
  console.log(JSON.stringify({mode,count:plugins.length,origin,grpc:groups.get(initial)?.address,scenario:values.scenario,watching,ui}));
  if(watching)console.log("\n  Workbench   "+origin+(ui?"\n  UI lab      "+ui:"")+"\n  Watching    panel, SDK contracts, "+(values.native?"native provider":"mock handlers")+"\n");
}catch(error){close();throw error}
