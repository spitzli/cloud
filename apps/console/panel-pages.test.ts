import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION } from "@spitzli/ui/styles";
import { createOperator } from "../operator/server.js";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";
import { createPluginHost } from "./plugin-host.js";
import { loadUiPlugins } from "./plugin-registry.js";
import { createConsole } from "./server.js";

const origin = "https://panel.example.eu";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture(origin = "https://panel.example.eu", host = "https://plugins.example.net") {
  const temp = mkdtempSync(join(tmpdir(), "operator-pages-"));
  const body = PLUGIN_DOCUMENT_PREFIX + `
    const port=new MessageChannel();
    port.port1.onmessage=e=>document.querySelector("main").textContent=JSON.stringify(e.data);
    window.parent.postMessage({type:"spitzli.ui.ready",version:1,channel:new URLSearchParams(location.search).get("channel")},new URLSearchParams(location.search).get("parent"),[port.port2]);
  ` + PLUGIN_DOCUMENT_SUFFIX;
  const manifest = JSON.stringify({schemaVersion:1, id:"example.cloud",version:"1.0.0",uiLibrary:UI_LIBRARY_VERSION,
    contributions:[{id:"context",slot:"operator_pages",title:"Context page",type:"page",artifact:{entry:"view.html",sha256:digest(body)}}, ...["operator","account"].flatMap(scope => [
      {id:scope,slot:scope+"_pages",title:scope+" panel",translations:{de:"<Sicher>"},type:"page",artifact:{entry:"view.html",sha256:digest(body)}},
      {id:scope+"-docs",slot:scope+"_pages",title:"Manual",type:"link",href:"https://docs.example.eu/guide"},
    ])]});
  let registry;
  try {
    writeFileSync(join(temp,"view.html"),body);
    writeFileSync(join(temp,"manifest.json"),manifest);
    registry=loadUiPlugins({origin:host,releases:[{manifest:"manifest.json",sha256:digest(manifest),slots:["operator_pages","account_pages"]}]},temp,origin)!;
  } finally { rmSync(temp,{recursive:true,force:true}); }
  const config: ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),port:3000,
    bind:"127.0.0.1",clientId:"product",scopes:"openid",accounts:{clientId:"account",scopes:"openid email"},uiPlugins:registry};
  const permission={status:200};
  const calls:string[]=[];
  const fetcher:Fetch=(url,init)=>{
    const bearer=new Headers(init?.headers).get("authorization");
    calls.push([init?.method,url,bearer].join(" "));
    if(init?.redirect!=="error" || !new Headers(init.headers).get("x-request-id")) return Promise.resolve(new Response(null,{status:403}));
    if((url===config.coreOrigin+"/v1/operator/config" && bearer==="Bearer staff" && init.method==="HEAD") ||
        (url===config.coreOrigin+"/v1/account/workspaces" && bearer==="Bearer customer" && init.method==="GET")) {
      return Promise.resolve(new Response(null,{status:permission.status}));
    }
    return Promise.resolve(new Response(null,{status:403}));
  };
  const cookie=(name:string,accessToken:string,path="/")=>sealCookie(config,name,{accessToken,csrf:"never-export"},now()+120,path).split(";")[0]!;
  return {
    registry,permission,calls,digest:digest(manifest),artifact:createPluginHost(registry,origin),
    profile:cookie("__Host-spitzli-personal-settings","profile"),
    operator:{app:createOperator({...config,basePath:"/operator"},fetcher),cookie:cookie("__Secure-spitzli-operator-session","staff","/operator"),base:"/operator/plugins"},
    account:{app:createConsole(config,fetcher),cookie:cookie("__Host-spitzli-account-session","customer"),base:"/account/plugins"},
  };
}

for(const scope of ["operator","account"] as const) {
  test(scope+" pages require fresh access, their own session and a pinned channel",async()=>{
    const f=fixture();
    const {app,cookie,base}=f[scope];
    const other=scope==="account"?"operator":"account";
    const path=base+"/ui/example.cloud/"+scope;
    const get=(url:string,value=cookie,site="same-origin",lang="en")=>app(new Request(origin+url,{headers:{cookie:value,"sec-fetch-site":site,"accept-language":lang}}));
    expect((await get(path,f[other].cookie)).status).toBe(303);
    expect((await get(base+"/pages.json",f[other].cookie)).status).toBe(401);
    expect((await get(path,f.profile)).status).toBe(303);
    expect((await get(path,f.profile)).headers.get("location")).toBe(
      (scope==="account"?"/account/sign-in":"/operator/login")+"?next="+encodeURIComponent(path.replace(/^\/operator/,"")));
    expect((await get(base+"/ui/example.cloud/"+other)).status).toBe(404);
    expect((await app(new Request(origin+path,{method:"POST",headers:{cookie}}))).status).toBe(405);
    expect(f.calls).toHaveLength(0);
    const listing=await get(base+"/pages.json");
    expect(listing.headers.get("cache-control")).toContain("no-store");
    const catalog=await listing.json() as {items:{path:string;title:string}[]};
    if(scope==="operator") {
      const special=base+"/ui/example.cloud/context";
      expect(catalog.items.shift()?.path).toBe(special);
      expect((await get(special)).status).toBe(200);
      expect((await get(special+"/context?release="+f.digest)).status).toBe(200);
    } else {
      expect(await (await get(base)).text()).toContain("Plugin pages");
    }
    expect(catalog.items.map(x=>x.path)).toEqual([path,path+"-docs"]);
    expect(catalog.items[0]?.title).toBe(scope+" panel");
    const doc=await (await get(path,cookie,"same-origin","de")).text();
    expect(doc).toContain("&lt;Sicher&gt;");
    expect(doc).not.toContain("<Sicher>");
    expect(doc).toContain('sandbox="allow-scripts"');
    expect(doc).toContain('src="'+base+'/bridge.js"');
    expect(doc).toContain('data-context="'+path+'/context?release='+f.digest+'"');
    const ctx=path+"/context?release="+f.digest;
    expect((await get(ctx,cookie,"cross-site")).status).toBe(404);
    expect((await get(ctx+"&release="+f.digest)).status).toBe(404);
    expect((await get(path+"/context?release="+"0".repeat(64))).status).toBe(404);
    expect(await (await get(ctx)).json()).toEqual({type:"spitzli.ui.context",version:1,locale:"en",scope,plugin:"example.cloud",contribution:scope});
    expect(await (await get(path+"-docs")).text()).toContain('rel="noopener noreferrer"');
    f.permission.status=403;
    for(const url of [ctx,path,base+"/pages.json",path+"-docs"])expect((await get(url)).status).toBe(404);
    f.permission.status=503;
    expect((await get(ctx)).status).toBe(503);
  });
}

test("isolated pages complete their real browser handshake at both mounts",async()=>{
  let serve: (request: Request) => Response | Promise<Response> = () => new Response(null,{status:503});
  const parent=Bun.serve({hostname:"127.0.0.1",port:0,fetch:req=>serve(req)});
  const artifact=Bun.serve({hostname:"127.0.0.1",port:0,fetch:req=>f.artifact(req)});
  const origin="http://127.0.0.1:"+parent.port;
  const f=fixture(origin,"http://localhost:"+artifact.port);
  const browser=await chromium.launch();
  try {
    for(const scope of ["operator","account"] as const) {
      const {app,cookie,base}=f[scope];
      const page=await browser.newPage({locale:"de",viewport:{width:390,height:850}});
      const errors:string[]=[];
      page.on("pageerror",err=>errors.push(err.message));
      serve=req=>{
        const headers=new Headers(req.headers);
        headers.set("cookie",cookie);
        return app(new Request(req,{headers}));
      };
      await page.goto(origin+base+"/ui/example.cloud/"+scope);
      await page.locator("#plugin-status").waitFor({state:"hidden",timeout:6000});
      const content=await page.frameLocator("#plugin-frame").locator("main").innerText({timeout:2500});
      expect(JSON.parse(content)).toEqual({type:"spitzli.ui.context",version:1,scope,locale:"de",plugin:"example.cloud",contribution:scope});
      expect(errors).toEqual([]);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      await page.close();
    }
  } finally {await browser.close();await parent.stop(true);await artifact.stop(true)}
},20000);
