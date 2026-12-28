import { expect,test } from "bun:test";
import { chromium } from "playwright";
import { randomBytes } from "node:crypto";
import { createOperator } from "./server.js";
import { now,sealCookie } from "../console/auth.js";
import { identityLabel } from "./identity-labels.js";

test("the API catalog remains readable without the viewer, including on mobile",async()=>{
 const origin="https://staff.example";
 const config={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",clientId:"operator",scopes:"openid",key:randomBytes(32),bind:"127.0.0.1",port:3002,basePath:"/operator"};
 const cookie=sealCookie(config,"__Secure-spitzli-operator-session",{csrf:"fixture",accessToken:"staff"},now()+120,"/operator").split(";")[0]!;
 const app=createOperator(config,(_url,init)=>{
   expect(init?.method).toBe("HEAD");
   return Promise.resolve(new Response(null,{status:200}));
 });
 const browser=await chromium.launch();
 try {
  for(const javaScriptEnabled of [false,true]){
   const page=await browser.newPage({javaScriptEnabled,viewport:{width:390,height:850}});
   await page.route("**/*",async route=>{
     const url=new URL(route.request().url());
     if(url.origin!==origin||url.pathname.endsWith("/scalar.js"))return route.abort();
     const response=await app(new Request(url,{headers:{cookie}}));
     await route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
   });
   await page.goto(origin+"/operator/docs");
   expect(await page.locator("#catalog details").count()).toBeGreaterThan(10);
   await page.locator("#catalog summary").first().click();
   expect(await page.locator("#catalog pre").first().isVisible()).toBeTrue();
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
   expect(await page.locator('a[href="/operator/docs/openapi.json"]').count()).toBe(1);
   await page.close();
  }
 } finally {await browser.close()}
});
test("only catalog labels are translated by the identity editor",()=>{
 expect(identityLabel("Anmeldung und Sitzungen")).toBe("Sign-in and sessions");
 expect(identityLabel("Neue Regel <abc>")).toBe("Neue Regel <abc>");
});

test("the mounted docs open Scalar automatically using the authenticated local specification",async()=>{
  const origin="https://staff.example";
  const config={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",clientId:"operator",scopes:"openid",key:randomBytes(32),bind:"127.0.0.1",port:3002,basePath:"/operator"};
  const cookie=sealCookie(config,"__Secure-spitzli-operator-session",{csrf:"fixture",accessToken:"staff"},now()+120,"/operator").split(";")[0]!;
  const app=createOperator(config,(_url,init)=>{
    expect(init?.method).toBe("HEAD");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer staff");
    return Promise.resolve(new Response(null,{status:200}));
  });
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage({viewport:{width:1366,height:850}});
    const requests:string[]=[];
    const errors:string[]=[];
    page.on("pageerror",err=>errors.push(err.message));
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      requests.push(url.href);
      if(url.origin!==origin)return route.abort();
      const response=await app(new Request(url,{headers:{cookie}}));
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    await page.goto(origin+"/operator/docs");
    await page.locator("#reference h1").first().waitFor({timeout:8000});
    expect(await page.locator("#catalog").isVisible()).toBeFalse();
    expect(await page.locator("#interactive").count()).toBe(0);
    expect(await page.locator("#reference").innerText()).toContain("Spitzli Cloud Operator API");
    expect(await page.locator("#reference").innerText()).toContain("/v1/operator/");
    expect(requests.filter(url=>url===origin+"/operator/docs/openapi.json")).toHaveLength(1);
    expect(requests.every(url=>url.startsWith(origin+"/operator/"))).toBeTrue();
    expect(errors).toEqual([]);
    await page.setViewportSize({width:390,height:850});
    expect(await page.locator("#reference").isVisible()).toBeTrue();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
    if(process.env.DOCS_TEST_DIR)await page.screenshot({path:process.env.DOCS_TEST_DIR+"/docs.png"});
  }finally{await browser.close()}
},20000);
