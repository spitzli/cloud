import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { hetznerCapabilities, infrastructure } from "./infrastructure.js";
import { prepare, providers, save, snapshot, InvalidSetting, Outdated } from "./provider-settings.js";
import { nativePanel } from "./native-panels.js";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { createOperator } from "./server.js";
import { createConsole } from "../console/server.js";
import { page as renderPage, withShell } from "../console/view.js";

const origin="https://operator.example.eu";
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),"provider-settings-"));
  const p={base:join(dir,"base"),runtime:join(dir,"active"),state:join(dir,"state")};
  Object.values(p).forEach(path=>mkdirSync(path));
  const baseline={
    hetzner:{profiles:{small:{location:"fsn1",image:"ubuntu-24.04",server_type:"cx23"}},default_profile:"small",firewall:42},
    cloudflare:{zone:"never-render",suffix:"example.eu",features:["address"]},
    "dedicated-vm":{health_path:"/healthz",bootstrap:{k3s_channel:"v1.35",helm_version:"v3.19.0",helm_sha256:"0".repeat(64)}},
  };
  for(const name of providers)writeFileSync(join(p.base,name+".yml"),JSON.stringify({...baseline[name],token_file:"/never-render"}));
  prepare(p);
  const config:ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",clientId:"operator",scopes:"openid",key:randomBytes(32),
    port:3002,bind:"127.0.0.1",managedServices:[...providers],providerSettings:true,basePath:"/operator"};
  const session={accessToken:"example",csrf:"fixture"};
  const auth={namedStaff:true};
  const fetcher:Fetch=(url,init)=>{
    expect(url).toBe(config.coreOrigin+"/v1/operator/saas");
    expect(init?.redirect).toBe("error");
    return Promise.resolve(Response.json(auth));
  };
  return {p,config,session,auth,fetcher,close:()=>rmSync(dir,{recursive:true,force:true})};
}

test("only operator pages bind infrastructure settings, including the JSON routes",async()=>{
  const f=fixture();
  try {
    const operator=createOperator(f.config,f.fetcher);
    const customer=createConsole({...f.config,basePath:undefined},f.fetcher);
    for(const id of providers){
      const path="/plugins/"+id+"/settings";
      expect(nativePanel(f.config,path)?.kind).toBe("selfValidated");
      expect(nativePanel(f.config,path+".json")).toBe(nativePanel(f.config,path));
      expect(nativePanel({...f.config,managedServices:[]},path)).toBeUndefined();
      const cookie=sealCookie(f.config,"__Host-spitzli-account-session",{accessToken:"customer"},now()+120).split(";")[0]!;
      const req=new Request(origin+"/operator"+path,{headers:{cookie}});
      expect((await operator(req)).status).toBe(303);
      expect((await customer(req)).status).not.toBe(200);
    }
  } finally {f.close()}
});

test("revision checks, origin and staff checks protect pending configuration",async()=>{
  const f=fixture();
  try {
    const {config,auth,session,fetcher,p}=f;
    const url=origin+"/plugins/cloudflare/settings.json";
    const run=(request:Request)=>infrastructure("cloudflare",{config,session,fetcher,request},p);
    const current=await run(new Request(url));
    expect(await current.text()).not.toContain("never-render");
    const etag=current.headers.get("etag")!;
    const put=(settings:object,csrf=session.csrf,site=origin)=>run(new Request(url,{method:"PUT",headers:{origin:site,
      "content-type":"application/json","x-csrf-token":csrf,"if-match":etag},body:JSON.stringify(settings)}));
    const updated={features:["address","proxy"]};
    expect((await put(updated,"wrong")).status).toBe(403);
    expect((await put(updated,session.csrf,"https://other.example")).status).toBe(403);
    auth.namedStaff=false;
    expect((await put(updated)).status).toBe(403);
    expect((await run(new Request(url))).status).toBe(403);
    auth.namedStaff=true;
    for(const invalid of [{...updated,zone:"other"},{features:[]},{features:["address","tunnel"]},{features:["address","address"]}])expect((await put(invalid)).status).toBe(400);
    expect((await put(updated)).status).toBe(200);
    expect((await put(updated)).status).toBe(412);
    expect(snapshot("cloudflare",p).pending).toBeTrue();
    prepare(p);
    expect(snapshot("cloudflare",p).pending).toBeFalse();
    expect(snapshot("cloudflare",p).active).toEqual(updated);
    expect((JSON.parse(readFileSync(join(p.runtime,"cloudflare.yml"),"utf8")) as {zone:string}).zone).toBe("never-render");
    writeFileSync(join(p.base,"cloudflare.yml"),JSON.stringify({features:["address"],suffix:"other.example"}));
    prepare(p);
    const stale=snapshot("cloudflare",p);
    expect(stale.conflict).toBeTrue();
    expect(()=>save("cloudflare",p,stale.etag,updated)).toThrow(Outdated);
    expect(save("cloudflare",p,stale.etag,undefined,true).conflict).toBeFalse();
  } finally {f.close()}
});

test("all provider pages render inline, and saved profiles and health checks survive the next rollout",async()=>{
  const f=fixture(),browser=await chromium.launch();
  try {
    const {config,session,fetcher,p}=f;
    const app=withShell({operator:true,accounts:false,updates:false},async request=>{
      const id=providers.find(k=>new URL(request.url).pathname===("/plugins/"+k+"/settings"))!;
      return infrastructure(id,{config,session,fetcher,request},p);
    });
    const page=await browser.newPage({locale:"en",colorScheme:"dark"});
    await page.route("**/*",async route=>{
      const req=route.request();
      if(new URL(req.url()).origin!==origin)return route.abort();
      const r=await app(new Request(req.url(),{method:req.method(),headers:req.headers(),body:req.postData()}));
      return route.fulfill({status:r.status,headers:Object.fromEntries(r.headers),body:Buffer.from(await r.arrayBuffer())});
    });
    for(const width of [1280,390]){
      await page.setViewportSize({width,height:900});
      for(const id of providers){
        await page.goto(origin+"/plugins/"+id+"/settings");
        expect(await page.locator("main form").first().isVisible()).toBeTrue();
        expect(await page.locator("main dialog").count()).toBe(0);
        expect(await page.content()).not.toContain("never-render");
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      }
    }
    const before=snapshot("hetzner",p);
    const profile={location:"nbg1",server_type:"cx33",image:"ubuntu-24.04"};
    const update={profiles:{small:profile},default_profile:"small"};
    expect(()=>save("hetzner",p,before.etag,{...update,profiles:{small:{...profile,location:"ash"}}})).toThrow(InvalidSetting);
    expect(save("hetzner",p,before.etag,update).pending).toBeTrue();
    const runner=snapshot("dedicated-vm",p);
    expect(()=>save("dedicated-vm",p,runner.etag,{...runner.settings,health_path:"//host"})).toThrow(InvalidSetting);
    await page.locator('[name=health_path]').fill("/ready");
    const submission=page.waitForResponse(r=>r.request().method()==="POST");
    await page.locator('button[name=action][value=save]').click();
    expect((await submission).status()).toBe(303);
    prepare(p);
    expect(snapshot("dedicated-vm",p).active.health_path).toBe("/ready");
    expect(snapshot("hetzner",p).active).toEqual(update);
  } finally {await browser.close();f.close()}
},20000);

test("staff-only server type catalog uses a read-only route",async()=>{
  const f=fixture();
  try {
    const path="/plugins/hetzner/server-types.json";
    const app=createOperator(f.config,f.fetcher);
    expect(nativePanel(f.config,path)?.path).toBe("/plugins/hetzner/settings");
    expect(nativePanel({...f.config,managedServices:["cloudflare"]},path)).toBeUndefined();
    const cookie=sealCookie(f.config,"__Secure-spitzli-operator-session",f.session,now()+120,"/operator").split(";")[0]!;
    f.auth.namedStaff=false;
    const url=origin+"/operator"+path;
    expect((await app(new Request(url))).status).toBe(303);
    expect((await app(new Request(url,{headers:{cookie}}))).status).toBe(403);
    expect((await app(new Request(url,{headers:{cookie},method:"PUT"}))).status).toBe(405);
  } finally {f.close()}
});

test("Hetzner autocomplete follows the profile location, keeps ARM and preserves manual entry on failure",async()=>{
  const f=fixture(),browser=await chromium.launch();
  try {
    const {config,session,fetcher,p}=f;
    const {pickerScript}=await import("./hetzner-picker.js");
    const app=withShell({operator:true,accounts:false,updates:false},request=>
      infrastructure("hetzner",{config:{...config,runnerArchitectures:["x86"]},session,fetcher,request},p));
    const page=await browser.newPage({locale:"en",viewport:{width:390,height:900}});
    page.setDefaultTimeout(4000);
    let fail=false;
    const metrics={cores:2,memory:4,disk:40,deprecated:[],recommended:[]};
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==="/hetzner-types.js")return route.fulfill({contentType:"text/javascript",body:pickerScript});
      if(url.pathname.endsWith("/server-types.json"))return route.fulfill({status:fail?503:200,json:{items:[
        {...metrics,name:"cax11",architecture:"arm",sites:["fsn1","hel1"],available:["hel1"]},
        {...metrics,name:"cx23",architecture:"x86",sites:["fsn1"],available:["fsn1"]},
      ]}});
      const r=await app(new Request(url,{headers:route.request().headers()}));
      return route.fulfill({status:r.status,headers:Object.fromEntries(r.headers),body:Buffer.from(await r.arrayBuffer())});
    });
    await page.goto(origin+"/plugins/hetzner/settings");
    const existing=page.locator('[name="profile.small.type"]');
    await existing.click();
    await page.getByRole("option",{name:/cax11/}).waitFor();
    expect(await page.locator('[role="option"]').first().innerText()).toContain("cx23");
    await existing.fill("arm");
    expect(await page.locator('[role="option"]').count()).toBe(1);
    expect(await page.locator('[role="option"]').innerText()).toContain("Currently unavailable");
    await existing.press("ArrowDown");
    await existing.press("Enter");
    expect(await existing.inputValue()).toBe("cax11");
    expect(await page.locator(".server-picker > small").first().innerText()).toContain("does not support");
    await page.getByRole("button",{name:"Add profile"}).click();
    await page.locator('[name="new.0.location"]').selectOption("hel1");
    const extra=page.locator('[name="new.0.type"]');
    await extra.click();
    expect(await page.locator('[role="listbox"]:visible [role="option"]').count()).toBe(1);
    await page.getByRole("option",{name:/cax11/}).click();
    expect(await extra.inputValue()).toBe("cax11");
    expect(await page.locator(".server-picker > small").last().innerText()).toContain("Available");
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
    fail=true;
    await page.reload();
    await page.getByText(/Catalog unavailable/).first().waitFor();
    expect(await existing.inputValue()).toBe("cx23");
    await existing.fill("cx33");
    expect(await existing.inputValue()).toBe("cx33");
  } finally {await browser.close();f.close()}
},20000);

test("add several Hetzner profiles inline, discard drafts and save a new default without changing existing profiles",async()=>{
  const f=fixture(),browser=await chromium.launch();
  try {
    const {config,session,fetcher,p}=f;
    const {pickerScript}=await import("./hetzner-picker.js");
    const app=withShell({operator:true,accounts:false,updates:false},request=>
      infrastructure("hetzner",{config,session,fetcher,request},p));
    const page=await browser.newPage({locale:"en",viewport:{width:390,height:900}});
    page.setDefaultTimeout(5000);
    const errors:string[]=[];
    page.on("pageerror",err=>errors.push(err.message));
    await page.route("**/*",async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==="/hetzner-types.js")return route.fulfill({contentType:"text/javascript",body:pickerScript});
      if(url.pathname.endsWith("/server-types.json"))return route.fulfill({json:{items:[
        {cores:2,memory:4,disk:40,deprecated:[],recommended:[],name:"cax11",architecture:"arm",sites:["fsn1"],available:["fsn1"]},
      ]}});
      const r=await app(new Request(url,{method:req.method(),headers:req.headers(),body:req.postData()}));
      return route.fulfill({status:r.status,headers:Object.fromEntries(r.headers),body:Buffer.from(await r.arrayBuffer())});
    });
    await page.goto(origin+"/plugins/hetzner/settings");
    const add=page.getByRole("button",{name:"Add profile"});
    const drafts=page.locator("[data-profile-draft]");
    const defaults=page.locator('select[name="default_profile"]');
    expect(await drafts.count()).toBe(0);
    await add.click();
    const first=drafts.first().locator("[data-profile-name]");
    const confirm=drafts.first().getByRole("button",{name:"Add to profiles"});
    await confirm.click();
    expect(await first.isVisible()).toBeTrue();
    await first.fill("small");
    expect(await first.evaluate(el=>!(el as HTMLInputElement).checkValidity())).toBeTrue();
    await first.fill("arm-test");
    await drafts.first().getByRole("combobox",{name:"Server type"}).click();
    await page.getByRole("option",{name:/cax11/}).click();
    await confirm.click();
    expect(await first.isVisible()).toBeFalse();
    expect(await drafts.first().innerText()).toContain("cax11 · fsn1 · ubuntu-24.04 · Not saved yet");
    expect(snapshot("hetzner",p).pending).toBeFalse();
    await drafts.first().getByRole("button",{name:"Edit"}).click();
    expect(await first.inputValue()).toBe("arm-test");
    await drafts.first().getByRole("button",{name:"Update profile"}).click();
    await defaults.selectOption("arm-test");
    await add.click();
    await drafts.last().locator("[data-profile-name]").fill("arm-test");
    expect(await drafts.last().locator("[data-profile-name]").evaluate(el=>!(el as HTMLInputElement).checkValidity())).toBeTrue();
    await drafts.last().getByRole("button",{name:"Remove draft"}).click();
    expect(await defaults.inputValue()).toBe("arm-test");
    await add.click();
    await drafts.last().locator("[data-profile-name]").fill("medium");
    await drafts.last().getByRole("combobox",{name:"Server type"}).fill("cx33");
    await drafts.last().getByRole("combobox",{name:"Server type"}).press("Escape");
    await drafts.last().getByRole("button",{name:"Add to profiles"}).click();
    await drafts.first().getByRole("button",{name:"Edit"}).click();
    await first.fill("medium");
    expect(await first.evaluate(el=>!(el as HTMLInputElement).checkValidity())).toBeTrue();
    await first.fill("arm-test");
    await defaults.selectOption("arm-test");
    await drafts.first().getByRole("button",{name:"Update profile"}).click();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
    const saved=page.waitForResponse(r=>r.request().method()==="POST");
    await page.locator('button[value="save"]').click();
    expect((await saved).status()).toBe(303);
    const result=snapshot("hetzner",p);
    expect(result.pending).toBeTrue();
    expect(result.settings.default_profile).toBe("arm-test");
    expect(result.settings.profiles).toEqual({
      small:{server_type:"cx23",location:"fsn1",image:"ubuntu-24.04"},
      "arm-test":{server_type:"cax11",location:"fsn1",image:"ubuntu-24.04"},
      medium:{server_type:"cx33",location:"fsn1",image:"ubuntu-24.04"},
    });
    prepare(p);
    expect(snapshot("hetzner",p).active).toEqual(result.settings);
    expect(errors).toEqual([]);
  } finally {await browser.close();f.close()}
},20000);

test("Hetzner permissions explain each action and keep selections independent", async () => {
  const browser = await chromium.launch();
  try {
    const app = withShell({operator:true, accounts:false, updates:false}, () =>
      Promise.resolve(renderPage("Hetzner Cloud", `<section><form>${hetznerCapabilities(["power","catalog"])}</form></section>`)));
    for (const [width, locale] of [[390,"de"],[1440,"en"]] as const) {
      const tab = await browser.newPage({locale, viewport:{width,height:900}});
      await tab.route("**/*", async intercept => {
        const url = new URL(intercept.request().url());
        if (url.origin !== origin) return intercept.abort();
        const response = await app(new Request(url, {headers:{"accept-language":locale}}));
        return intercept.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
      });
      await tab.goto(origin+"/plugins/hetzner/settings");
      const items = tab.locator(".hetzner-permissions");
      expect(await items.getByRole("checkbox").count()).toBe(9);
      expect(await items.locator("small:visible").count()).toBe(9);
      const power = items.getByRole("checkbox",{name:locale==="de"?"Ein- und Ausschalten":"Power controls",exact:true});
      expect(await power.isChecked()).toBeTrue();
      expect(await items.locator("#hint-power").innerText()).toContain(locale==="de"?"neu starten":"restart");
      await items.locator("#hint-power").click();
      await items.locator("#hint-metrics").click();
      expect(await items.locator("input:checked").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("name")))).toEqual(["feature.metrics","feature.catalog"]);
      expect(await tab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
    }
  } finally { await browser.close(); }
});
