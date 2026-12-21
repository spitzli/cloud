import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {createServer as createH2Server} from "node:http2";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {once} from "node:events";
import {connectNodeAdapter} from "@connectrpc/connect-node";
import {createSandbox,services,type PluginId} from "@spitzli/sandbox";
import {defineSandbox} from "@spitzli/plugin";
import {VirtualMachines} from "@spitzli/hetzner";
import {nativeHetzner} from "./hetzner-sandbox/bridge.js";

const {values} = parseArgs({options:{
  scope:{type:"string",default:"operator"},plugins:{type:"string",default:"hetzner"},scenario:{type:"string",default:"populated"},
  port:{type:"string",default:"0"},origin:{type:"string"},native:{type:"boolean"},list:{type:"boolean"},help:{type:"boolean"},
}});
if(values.help||values.list){
  console.log(values.list ? Object.keys(services).join("\n") :
    "bun run plugin:dev [--plugins hetzner,cloudflare] [--scenario empty] [--scope project:42] [--port 4040] [--origin http://localhost:5173] [--native] [--list]");
  process.exit(0);
}
const [kind,id,extra]=values.scope.split(":");
if(extra!==undefined || (kind==="operator"?id!==undefined:!id||!["account","project"].includes(kind!)))
  throw Error("Scope must be operator, project:ID or account:ID");
const scope=kind==="account"?{kind,id} as const:kind==="project"?{kind,id:id!} as const:{kind:"operator"} as const;
const plugins=values.plugins.split(",") as PluginId[];
const port=Number(values.port);
const allowed=values.origin;
if(!Number.isInteger(port)||port<0||port>65535)throw Error("Invalid port");
if(allowed && (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(allowed)||new URL(allowed).origin!==allowed))
  throw Error("Use one explicit local development origin");
if(values.native && values.plugins!=="hetzner")throw Error("Native mode supports only Hetzner");
const panel=readFileSync(new URL("./plugin-dev/index.html",import.meta.url));
const script=execFileSync("bun",["build",fileURLToPath(new URL("./plugin-dev/panel.ts",import.meta.url)),"--target=browser","--minify"],{maxBuffer:4_194_304});
const mode=values.native?"native":"mock";
const nativeScenarios=["populated","empty","lost-create"];
async function make(scenario:string){
  const events: {method:string;code:number;durationMs:number}[]=[];
  const native=values.native ? await nativeHetzner(scenario) : undefined;
  try {
    const sandbox=createSandbox({
      ...(native ? {definitions:[defineSandbox({id:"hetzner",service:VirtualMachines,scenarios:nativeScenarios,create:()=>native.implementation})]} : {plugins}),
      scenario,scope,onCall(event){events.push(event);if(events.length>50)events.shift()},
    });
    const handle=connectNodeAdapter({routes:sandbox.routes,readMaxBytes:1_048_576,writeMaxBytes:4_194_304,maxTimeoutMs:30_000});
    return {handle,events,close:()=>native?.close(),scenario,scenarios:sandbox.scenarios,methods:sandbox.methods};
  } catch(error){native?.close();throw error}
}
let current=await make(values.scenario);
let resetting=false;
const grpc=createH2Server((req,res)=>{
  if(req.headers.authorization||req.headers.cookie||req.headers.origin){res.writeHead(403).end();return}
  current.handle(req,res);
});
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
  if(origin===allowed && allowed){
    res.setHeader("Access-Control-Allow-Origin",allowed);
    res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers","Content-Type,Connect-Protocol-Version,Connect-Timeout-Ms,X-User-Agent,X-Grpc-Web,Grpc-Timeout,X-Request-Id,Connect-Accept-Encoding,Connect-Content-Encoding,Grpc-Encoding,Grpc-Accept-Encoding");
    res.setHeader("Access-Control-Expose-Headers","Grpc-Status,Grpc-Message,Grpc-Status-Details-Bin");
    res.setHeader("Vary","Origin");
  }
  if(req.method==="OPTIONS"){res.writeHead(204).end();return}
  if(url.pathname==="/__sandbox"){
    if(origin && origin!==local){res.writeHead(403).end();return}
    if(req.method==="POST"){
      const scenario=url.searchParams.get("scenario");
      if(req.headers["x-sandbox-action"]!=="reset"||!scenario||!current.scenarios.includes(scenario)){res.writeHead(400).end();return}
      if(resetting){res.writeHead(409).end();return}
      resetting=true;
      try{
        const next=await make(scenario);
        current.close();
        current=next;
      }catch{res.writeHead(503).end();return}
      finally{resetting=false}
    }else if(req.method!=="GET"){res.writeHead(405).end();return}
    const {scenario,scenarios,methods,events}=current;
    res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({plugins,mode,scope,scenario,scenarios,methods,events}));
    return;
  }
  if(req.method==="GET" && (url.pathname==="/"||url.pathname==="/panel.js")){
    const home=url.pathname==="/";
    res.writeHead(200,{"content-type":home?"text/html;charset=utf-8":"text/javascript"}).end(home?panel:script);
    return;
  }
  if(req.method!=="POST"){res.writeHead(405).end();return}
  current.handle(req,res);
}
const web=createServer((req,res)=>{
  void handleWeb(req,res).catch(()=>{if(!res.headersSent)res.writeHead(500);res.end()});
});
function close(){
  current.close();
  web.close();
  grpc.close();
  setTimeout(()=>process.exit(0),1000).unref();
}
process.once("SIGTERM",close);
process.once("SIGINT",close);
try{
  web.listen(port,"127.0.0.1");
  await once(web,"listening");
  grpc.listen(0,"127.0.0.1");
  await once(grpc,"listening");
  const address=(server:typeof web|typeof grpc)=>{
    const a=server.address();
    if(!a||typeof a==="string")throw Error("Missing local address");
    return "http://127.0.0.1:"+a.port;
  };
  console.log(JSON.stringify({mode,plugins,origin:address(web),grpc:address(grpc),scenario:current.scenario}));
}catch(error){close();throw error}
