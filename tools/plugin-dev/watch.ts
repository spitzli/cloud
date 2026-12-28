import {watch} from "chokidar";
import {once} from "node:events";
import type {ServerResponse} from "node:http";
import {resolve,relative,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";
import {regenerate} from "./generate.mjs";

export const root=fileURLToPath(new URL("../../",import.meta.url));
export type Graph=typeof import("./runtime.js");
export type Fixture=NonNullable<Parameters<Graph["createSandbox"]>[0]>["definitions"];
export type Kind="panel"|"mock"|"sdk"|"native"|"scenario"|"start";
type Update={phase:"ready"|"building"|"error";revision:number;kind:Kind;message:string};

export class Updates {
  private state:Update={phase:"ready",revision:0,kind:"start",message:""};
  private readonly clients=new Set<ServerResponse>();
  subscribe(res:ServerResponse){
    if(this.clients.size>=32){res.writeHead(503).end();return}
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Accel-Buffering":"no"});
    this.clients.add(res);
    const heartbeat=setInterval(()=>{if(!res.write(": keepalive\n\n"))res.end()},15000);
    res.once("close",()=>{clearInterval(heartbeat);this.clients.delete(res)});
    res.write("data: "+JSON.stringify(this.state)+"\n\n");
  }
  send(kind:Kind,phase:Update["phase"],message=""){
    this.state={kind,phase,message,revision:this.state.revision+Number(phase==="ready")};
    for(const res of this.clients)res.write("data: "+JSON.stringify(this.state)+"\n\n");
  }
  close(){for(const res of this.clients)res.end()}
}

const families:Record<string,string[]>={
  "packages/sandbox/src/hetzner.ts":["hetzner"],
  "packages/sandbox/src/stripe.ts":["stripe"],
  "packages/sandbox/src/business.ts":["billing","stripe"],
  "packages/sandbox/src/project-status.ts":["project-status"],
  "packages/sandbox/src/resources.ts":["cloudflare","hetzner-dns","r2","object-storage","zitadel"],
  "tools/plugin-dev/domains.ts":["app-domains","buildkit","dedicated-vm"],
  "tools/plugin-dev/standalone.ts":["hosting","mail","object-storage","postgres","neon"],
  "tools/plugin-dev/legacy.ts":["archives","echo-demo","release-checklist","lumaserv-compute","github-repository","mail-relay"],
};
export function classify(path:string,source?:string,fixture?:string):Kind|undefined {
  if(fixture&&path===fixture)return "mock";
  if(source&&/^(src\/.+\.rs|Cargo\.toml|Cargo\.lock|rust-toolchain\.toml)$/.test(relative(source,path)))return "native";
  const file=relative(root,path);
  if(/^tools\/hetzner-sandbox\/(tokens|sandbox)\.rs$/.test(file))return "native";
  if(/^(contracts\/.+\.proto|contracts\/spitzli\/billing\/v1\/requests.json|buf\.yaml|tools\/plugin-(sdks|rust-sdks|validators)\.mjs)$/.test(file))return "sdk";
  if(/^tools\/plugin-dev\/(panel\.ts|live\.ts|de\.json|examples\.ts)$/.test(file)||
    /^apps\/plugin-workbench\/(src\/.+|vite\.config\.ts)$/.test(file))return "panel";
  if(file.endsWith(".test.ts"))return;
  if(/^packages\/(plugin|sandbox)\/src\/.+\.ts$/.test(file)&&!/(services\.ts|\.d\.ts)$/.test(file))return "mock";
  if(file in families||file==="tools/plugin-dev/organization.ts"||file==="tools/plugin-dev/runtime.ts")return "mock";
}
export function applies(ids:string[],files:string[]){
  return files.some(file=>{
    const names=families[relative(root,file)];
    return !names||ids.some(id=>names.includes(id));
  });
}

// Coalesce editor saves. A second build can never overtake the first one.
export function queue(build:(kind:Kind,files:string[])=>Promise<void>,ms=130){
  const pending=new Map<Kind,Set<string>>();
  let timer:ReturnType<typeof setTimeout>|undefined;
  let busy=false;
  async function flush(){
    if(busy)return;
    busy=true;
    try{
      while(pending.size){
        const [kind,files]=pending.entries().next().value!;
        pending.delete(kind);
        await build(kind,[...files]);
      }
    }finally{busy=false}
  }
  return {
    add(kind:Kind,path:string){
      const files=pending.get(kind)??new Set<string>();
      files.add(path);
      pending.set(kind,files);
      clearTimeout(timer);
      timer=setTimeout(()=>void flush(),ms);
    },
    close(){clearTimeout(timer);pending.clear()},
  };
}
export async function watchDevelopment(options:{
  native:boolean;source?:string;fixture?:string;extension?:string;
  update:(kind:Kind,files:string[],load:()=>Promise<{graph:Graph;definitions:Fixture}>)=>Promise<void>;
}){
  const {source,fixture,extension}=options;
  // This Vite runner has no listening socket. Only the trusted plugin code is evaluated here.
  const runner=await createServer({
    root,configFile:false,envFile:false,publicDir:false,appType:"custom",logLevel:"silent",
    server:{middlewareMode:true,watch:null,ws:false,hmr:false},
    ssr:{noExternal:[/^@spitzli\//]},optimizeDeps:{noDiscovery:true},
  });
  const extras=new Set<string>();
  async function load(){
    runner.environments.ssr.moduleGraph.invalidateAll();
    const graph=await runner.ssrLoadModule("/tools/plugin-dev/runtime.ts") as Graph;
    let definitions:Fixture;
    if(fixture){
      const module=await runner.ssrLoadModule("/@fs/"+fixture);
      const definition:unknown=module.default;
      if(!definition||typeof definition!=="object"||!("service" in definition)||!("create" in definition))
        throw Error("Export a default defineSandbox(...) fixture.");
      definitions=[definition as NonNullable<Fixture>[number]];
      // Track local data and helper imports without watching an entire plugin checkout.
      const modules=runner.environments.ssr.moduleGraph;
      const seen=new Set<string>();
      function dependencies(path:string){
        if(seen.has(path))return;
        seen.add(path);
        for(const dependency of modules.getModuleById(path)?.importedModules??[]){
          const imported=dependency.file;
          if(!imported||relative(dirname(fixture!),imported).startsWith("..")||
              imported.includes("/node_modules/")||imported.includes("/packages/providers/")||
              !/\.(?:[mc]?[jt]s|json)$/.test(imported)||seen.has(imported))continue;
          if(!extras.has(imported)){
            extras.add(imported);
            watcher.add(imported);
          }
          dependencies(imported);
        }
      }
      dependencies(fixture);
    }
    return {graph,definitions};
  }
  const paths=["apps/plugin-workbench/src","apps/plugin-workbench/vite.config.ts","contracts","buf.yaml","tools/plugin-dev","tools/plugin-sdks.mjs","tools/plugin-rust-sdks.mjs",
    "tools/plugin-validators.mjs","packages/plugin/src","packages/sandbox/src"].map(f=>resolve(root,f));
  if(fixture)paths.push(fixture);
  if(extension)for(const p of ["provider/src","provider/build.rs","provider/Cargo.toml","proto","descriptor.bin",
    "manifest.yml","buf.yaml","buf.lock","Cargo.toml","Cargo.lock","rust-toolchain.toml"])paths.push(resolve(extension,p));
  if(options.native&&!extension)paths.push(resolve(root,"tools/hetzner-sandbox"));
  if(source)for(const p of ["src","Cargo.toml","Cargo.lock","rust-toolchain.toml"])paths.push(resolve(source,p));
  const jobs=queue(async(kind,files)=>{
    try{
      await options.update(kind,files,async()=>{
        if(kind==="sdk")await regenerate(root);
        return load();
      });
    }catch(error){console.error("[watch]",error instanceof Error?error.message:"Build failed")}
  });
  const watcher=watch(paths,{ignoreInitial:true,followSymlinks:false,atomic:true,
    ignored:(file)=>/(?:^|\/)(?:target|node_modules|\.git)(?:\/|$)/.test(relative(root,file))});
  watcher.on("all",(_,file)=>{
    const local=extension&&/^(provider\/src\/.+\.rs|provider\/build\.rs|provider\/Cargo\.toml|proto\/.+\.proto|descriptor\.bin|manifest\.yml|buf\.(yaml|lock)|Cargo\.(toml|lock)|rust-toolchain\.toml)$/.test(relative(extension,file));
    const kind=local?"native":classify(file,source,fixture)??(extras.has(file)?"mock":undefined);
    if(extension&&!local&&kind!=="panel")return;
    if(kind&&(kind!=="native"||options.native))jobs.add(kind,file);
  });
  watcher.on("error",()=>console.error("[watch] File watcher unavailable. Check your system watch limits."));
  await once(watcher,"ready");
  return {load,async close(){jobs.close();await watcher.close();await runner.close()}};
}
