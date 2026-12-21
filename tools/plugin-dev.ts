import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {createServer as createH2Server} from "node:http2";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {connectNodeAdapter} from "@connectrpc/connect-node";
import {Code,ConnectError} from "@connectrpc/connect";
import {createSandbox,services} from "@spitzli/sandbox";
import {defineSandbox} from "@spitzli/plugin";
import {VirtualMachines} from "@spitzli/hetzner";
import {nativeHetzner} from "./hetzner-sandbox/bridge.js";
import {actionPage,inventory,isSDK,type Action} from "./plugin-dev/organization.js";

const {values} = parseArgs({options:{
  scope:{type:"string",default:"operator"},plugins:{type:"string"},scenario:{type:"string",default:"populated"},
  port:{type:"string",default:"0"},origin:{type:"string"},native:{type:"boolean"},list:{type:"boolean"},help:{type:"boolean"},all:{type:"boolean"},
}});
const catalog=inventory();
if(values.help||values.list){
  console.log(values.list ? [...catalog.keys()].sort().join("\n") :
    "bun run plugin:dev [--all | --plugins hetzner,cloudflare] [--scenario empty] [--scope project:42] [--port 4400] [--origin http://localhost:5173] [--native]");
  process.exit(0);
}
const [kind,id,extra]=values.scope.split(":");
if(extra!==undefined || (kind==="operator"?id!==undefined:!id||!["account","project"].includes(kind!)||!/^[1-9][0-9]{0,18}$/.test(id)))
  throw Error("Scope must be operator, project:ID or account:ID");
const scope=kind==="account"?{kind,id} as const:kind==="project"?{kind,id:id!} as const:{kind:"operator"} as const;
if(values.all&&(values.plugins||values.native))throw Error("Choose --all or one server configuration");
const plugins=values.all?["hetzner",...[...catalog.keys()].filter(k=>k!=="hetzner")]:(values.plugins??"hetzner").split(",");
if(new Set(plugins).size!==plugins.length||plugins.some(k=>!catalog.has(k)))throw Error("Unknown or duplicate plugin. Use --list.");
const entries=plugins.map(k=>catalog.get(k)!);
const port=Number(values.port);
const allowed=values.origin;
if(!Number.isInteger(port)||port<0||port>65535)throw Error("Invalid port");
if(allowed && (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(allowed)||new URL(allowed).origin!==allowed))
  throw Error("Use one explicit local development origin");
if(values.native && plugins.join()!=="hetzner")throw Error("Native mode supports only Hetzner");
const panel=readFileSync(new URL("./plugin-dev/index.html",import.meta.url));
const script=execFileSync("bun",["build",fileURLToPath(new URL("./plugin-dev/panel.ts",import.meta.url)),"--target=browser","--minify"],{maxBuffer:4_194_304});
const mode=values.native?"native":"mock";
const nativeScenarios=["populated","empty","lost-create"];
const actionScenarios=["populated","empty","read-only","offline","permission-denied","rate-limited","slow"];
type Event={method:string;code:number;durationMs:number};
async function make(ids:string[],scenario:string){
  const events:Event[]=[];
  function onCall(event:Event){events.push(event);if(events.length>50)events.shift()}
  const sdk=ids.filter(isSDK);
  const pages=new Map(ids.map(key=>[key,actionPage(catalog.get(key)!,scenario,scope.id??"42")]));
  const native=values.native ? await nativeHetzner(scenario) : undefined;
  try {
    const sandbox=sdk.length?createSandbox({
      ...(native ? {definitions:[defineSandbox({id:"hetzner",service:VirtualMachines,scenarios:nativeScenarios,create:()=>native.implementation})]} : {plugins:sdk}),
      scenario,scope,onCall,
    }):undefined;
    const scenarios=sandbox?.scenarios??actionScenarios;
    if(!scenarios.includes(scenario))throw Error("Unsupported scenario");
    const handle=sandbox?connectNodeAdapter({routes:sandbox.routes,readMaxBytes:1_048_576,writeMaxBytes:4_194_304,maxTimeoutMs:30_000}):undefined;
    return {handle,events,onCall,pages,close:()=>native?.close(),scenario,scenarios,methods:sandbox?.methods??[]};
  }catch(error){native?.close();throw error}
}
type Runtime=Awaited<ReturnType<typeof make>>;
type Group={ids:string[];current:Runtime;resetting:boolean;grpc?:ReturnType<typeof createH2Server>;address?:string};
const groups=new Map<string,Group>();
const initial=plugins[0]!;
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
    const value=action.run(input as Record<string,unknown>);
    res.end(JSON.stringify(value));
  }catch(error){
    code=error instanceof ConnectError?error.code:Code.InvalidArgument;
    res.statusCode=({[Code.PermissionDenied]:403,[Code.NotFound]:404,[Code.Unavailable]:503,[Code.ResourceExhausted]:429} as Record<number,number>)[code]??400;
    res.end(JSON.stringify({code,message:error instanceof ConnectError?error.rawMessage:"Invalid fixture request"}));
  }finally{state.onCall({method:name,code,durationMs:Date.now()-started})}
}
async function handleWeb(req:IncomingMessage,res:ServerResponse){
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
  res.setHeader("X-Content-Type-Options","nosniff");
  const origin=req.headers.origin;
  const local="http://127.0.0.1:"+req.socket.localPort;
  if(req.headers.host!==local.slice(7)||req.headers.authorization||req.headers.cookie||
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
      if(req.headers["x-sandbox-action"]!=="reset"||!scenario||!current.scenarios.includes(scenario)){res.writeHead(400).end();return}
      if(group.resetting){res.writeHead(409).end();return}
      group.resetting=true;
      try{
        const next=await make(group.ids,scenario);
        current.close();
        group.current=next;
      }catch{res.writeHead(503).end();return}
      finally{group.resetting=false}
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
  if(req.method==="OPTIONS"){res.writeHead(204).end();return}
  if(!match&&req.method==="GET" && (path==="/"||path==="/panel.js")){
    res.writeHead(200,{"content-type":path==="/"?"text/html;charset=utf-8":"text/javascript"}).end(path==="/"?panel:script);
    return;
  }
  if(req.method!=="POST"){res.writeHead(405).end();return}
  if(!current.handle|| (match&&(!isSDK(key)||!services[key].some(s=>s.methods.some(m=>path==="/"+s.typeName+"/"+m.name))))) {
    res.writeHead(404).end();return;
  }
  req.url=path+url.search;
  current.handle(req,res);
}
const web=createServer((req,res)=>{
  void handleWeb(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});
});
function close(){
  for(const g of new Set(groups.values())){g.current.close();g.grpc?.close()}
  web.close();
  setTimeout(()=>process.exit(0),1000).unref();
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
  for(const ids of values.all?plugins.map(k=>[k]):[plugins]){
    const group:Group={ids,current:await make(ids,values.scenario),resetting:false};
    for(const key of ids)groups.set(key,group);
    if(group.current.handle){
      group.grpc=createH2Server((req,res)=>{
        if(req.headers.authorization||req.headers.cookie||req.headers.origin){res.writeHead(403).end();return}
        group.current.handle!(req,res);
      });
      group.address=await listen(group.grpc,0);
    }
  }
  const origin=await listen(web,port);
  console.log(JSON.stringify({mode,count:plugins.length,origin,grpc:groups.get(initial)?.address,scenario:values.scenario}));
}catch(error){close();throw error}
