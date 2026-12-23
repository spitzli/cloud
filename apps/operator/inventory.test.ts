import { expect,test } from "bun:test";
import { chromium } from "playwright";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { createOperator } from "./server.js";
import { loadConfig,sealCookie,now } from "../console/auth.js";
const origin="https://staff.example",core="http://127.0.0.1:8090",stripe="http://127.0.0.1:8790";
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"operator-catalog-"));
  const secret=randomBytes(32).toString("hex");
  writeFileSync(join(dir,"key"),randomBytes(32).toString("hex"),{mode:0o600});
  writeFileSync(join(dir,"provider"),secret,{mode:0o600});
  writeFileSync(join(dir,"config.json"),JSON.stringify({
    origin,coreOrigin:core,issuer:origin,clientId:"staff",scopes:"openid",sessionKeyFile:"key",
    basePath:"/operator",billingInstallation:"1784836528229414400",stripePlugin:{origin:stripe,tokenFile:"provider"},
    providerSettings:true,managedServices:["zitadel","dedicated-vm","hetzner","cloudflare"]
  }));
  const config=loadConfig(join(dir,"config.json"));
  if(process.env.OPERATOR_BRANDING_FIXTURE) config.branding=JSON.parse(readFileSync(process.env.OPERATOR_BRANDING_FIXTURE,"utf8")) as typeof config.branding;
  const cookie=sealCookie(config,"__Secure-spitzli-operator-session",{csrf:"fixture",accessToken:"staff"},now()+120,"/operator").split(";")[0]!;
  const state={staff:true,identity:404,writes:0};
  const reply=(url:string,init?:RequestInit)=>{
    if (init?.method && init.method!=="GET") state.writes++;
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer "+(url.startsWith(stripe)?secret:"staff"));
    if(url===core+"/v1/operator/identity")return new Response(null,{status:state.identity});
    if(url===core+"/v1/operator/saas")return Response.json({namedStaff:state.staff});
    if(url===core+"/v1/operator/plugins")return Response.json({items:[],controlPlane:true});
    if(url===core+"/v1/operator/plugin-control/catalog")return Response.json({items:[]});
    if(url===core+"/v1/operator/billing/policy")return Response.json({policy:null,revision:0},{headers:{etag:'"0"'}});
    if(url===stripe+"/billing/status")return Response.json({configured:false,environment:"test",authorized:false});
    throw new Error("Unexpected operator request");
  };
  const app=createOperator(config,(url,init)=>Promise.resolve(reply(url,init)));
  return {state,secret,app,cookie,remove:()=>rmSync(dir,{recursive:true,force:true})};
}
test("Identity overview requires named staff and never masks a denied catalog",async()=>{
 const f=fixture();
 try{
   const get=()=>f.app(new Request(origin+"/operator/identity",{headers:{cookie:f.cookie}}));
   const page=await get();
   expect(page.status).toBe(200);
   const html=await page.text();
   expect(html).toContain('href="/operator/plugins"');
   expect(html).not.toContain("/ui/console/");
   expect(html).not.toContain('action="/operator/identity');
   f.state.staff=false;expect((await get()).status).toBe(403);
   f.state.staff=true;f.state.identity=403;expect((await get()).status).toBe(403);
   f.state.identity=502;expect((await get()).status).toBe(502);
 }finally{f.remove()}
});
test.each(["de","en"])("Inventory, sign-in overview and first billing steps in %s",async lang=>{
 const f=fixture(),browser=await chromium.launch();
 try {
  const page=await browser.newPage({colorScheme:lang==="de"?"dark":"light",locale:lang});
  page.setDefaultTimeout(5000);
  await page.route("**/*",async route=>{
    const req=route.request();
    if(new URL(req.url()).origin!==origin)return route.abort();
    const response=await f.app(new Request(req.url(),{method:req.method(),headers:{...req.headers(),cookie:f.cookie,"accept-language":lang}}));
    return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
  });
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:960});
    for(const path of ["plugins","identity","plugins/billing/manage","plugins/stripe/connect"]){
      await page.goto(origin+"/operator/"+path);
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      const sidebar=page.locator("#operator-nav");
      const toggle=page.locator("label.mobile-nav-button");
      if(width===390) {
        expect(await sidebar.isVisible()).toBeFalse();
        await toggle.click();
      }
      const active=sidebar.locator("details[open] [aria-current]");
      expect(await active.count()).toBe(1);
      expect(await active.getAttribute("href")).toBe("/operator/"+path);
      expect(await active.isVisible()).toBeTrue();
      expect(await sidebar.locator(":scope > a[href^='/operator/plugins']").count()).toBe(0);
      expect(await sidebar.locator("details[open] > summary").innerText()).toBe("Plugins");
      const operations=sidebar.locator("details").filter({has:page.locator("a[href='/operator/customers']")});
      const customers=operations.locator("a[href='/operator/customers']");
      expect(await customers.isVisible()).toBeFalse();
      await operations.locator("summary").press("Enter");
      expect(await customers.isVisible()).toBeTrue();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      await operations.locator("summary").click();
      expect(await customers.isVisible()).toBeFalse();
      if(width===390) await toggle.click();
      const contents=await page.locator("main").innerText();
      expect(contents).not.toContain(f.secret);
      if(path==="plugins"){
        for(const provider of ["zitadel","hetzner","cloudflare","stripe"]) {
          for(const surface of [".sidebar",".provider-list"]) {
            const mark=page.locator(surface+' [data-provider="'+provider+'"]');
            expect(await mark.count()).toBe(1);
            expect(await mark.getAttribute("aria-hidden")).toBe("true");
            expect(await mark.evaluate(async el=>{
              const css=getComputedStyle(el);
              const src=css.getPropertyValue("--provider-logo").match(/data:image\/svg\+xml;base64,[a-zA-Z0-9+/=]+/)?.[0];
              if(!src) return false;
              const image=new Image();
              image.src=src;
              await image.decode();
              return image.naturalWidth>0 && css.maskImage.includes("data:image/") &&
                css.backgroundImage==="none" && css.backgroundColor===css.color &&
                css.color===getComputedStyle(el.parentElement!).color && css.boxShadow==="none";
            })).toBeTrue();
          }
        }
        expect(await page.locator(".provider-row").count()).toBe(6);
        for(const label of ["ZITADEL","Hetzner Cloud","Cloudflare","Dedicated VM",lang==="de"?"Einrichtung erforderlich":"Setup required"])expect(contents).toContain(label);
        expect(await page.locator(".provider-row").first().getAttribute("href")).toBe("/operator/plugins/billing/manage");
      }
      if(path==="identity")expect(contents).toContain(lang==="de"?"Persönliche Sicherheit":"Personal security");
      if(path==="plugins/billing/manage"){
        expect(contents).not.toContain("describe");
        expect(await page.locator(".bill-step").count()).toBe(3);
        expect(await page.locator("input[name=confirm]").first().isChecked()).toBeFalse();
      }
      if(process.env.OPERATOR_VISUAL_DIR && lang==="de")await page.screenshot({path:join(process.env.OPERATOR_VISUAL_DIR,path.replaceAll("/","-")+"-"+width+".png"),fullPage:true});
    }
  }
  expect(f.state.writes).toBe(0);
 }finally{await browser.close();f.remove()}
});

test("sidebar groups survive reloads, language changes and navigation independently",async()=>{
  const f=fixture(),browser=await chromium.launch();
  try {
    let lang="en";
    const page=await browser.newPage({viewport:{width:1280,height:940}});
    page.setDefaultTimeout(5000);
    await page.route("**/*",async route=>{
      const req=route.request();
      if(new URL(req.url()).origin!==origin)return route.abort();
      const response=await f.app(new Request(req.url(),{headers:{...req.headers(),cookie:f.cookie,"accept-language":lang}}));
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    const plugins=page.locator('[data-nav-group="operator.plugins"]');
    const operations=page.locator('[data-nav-group="operator.operations"]');
    const link=plugins.locator('a[href="/operator/plugins"]');
    const customers=operations.locator('a[href="/operator/customers"]');
    await page.goto(origin+"/operator/settings");
    expect(await link.isVisible()).toBeFalse();
    await plugins.locator("summary").click();
    await page.reload();
    expect(await link.isVisible()).toBeTrue();
    expect(await customers.isVisible()).toBeFalse();
    await operations.locator("summary").press("Enter");
    lang="de";
    await link.click();
    await page.waitForURL(origin+"/operator/plugins");
    expect(await customers.isVisible()).toBeTrue();
    await plugins.locator("summary").click();
    await page.reload();
    expect(await link.isVisible()).toBeFalse();
    expect(await customers.isVisible()).toBeTrue();
    await page.setViewportSize({width:390,height:900});
    await page.locator("label.mobile-nav-button").click();
    await plugins.locator("summary").click();
    await page.reload();
    expect(await link.isVisible()).toBeTrue();
    await plugins.locator('a[href="/operator/identity"]').click();
    await page.waitForURL(origin+"/operator/identity");
    expect(await page.locator("#operator-nav").isVisible()).toBeFalse();
    await page.locator("label.mobile-nav-button").click();
    expect(await link.isVisible()).toBeTrue();
    expect(await customers.isVisible()).toBeTrue();
    expect(await page.evaluate(()=>localStorage.getItem("spitzli.sidebar.v1.account.plugins"))).toBeNull();
    await page.addInitScript(()=>{Object.defineProperty(window,"localStorage",{get(){throw new Error("storage unavailable")}})});
    await page.reload();
    expect(await link.isVisible()).toBeTrue();
    await plugins.locator("summary").click();
    expect(await link.isVisible()).toBeFalse();
  }finally{await browser.close();f.remove()}
},20000);
