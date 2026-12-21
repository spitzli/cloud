import {expect, test} from "bun:test";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {now,sealCookie,type ConsoleConfig} from "./auth.js";
import {createConsole} from "./server.js";
import {chromium} from "playwright";

test("Organization owners see only their own customer projection and cannot select another tenant",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"customer-billing-"));
 const tokenFile=join(dir,"token");
 const token="c".repeat(64);
 writeFileSync(tokenFile,token,{mode:0o600});
 const origin="https://console.example", path="/account/organizations/42/billing";
 const config:ConsoleConfig={origin,issuer:"https://login.example",coreOrigin:"http://127.0.0.1:8080",key:Buffer.alloc(32),
   bind:"127.0.0.1",port:3000,scopes:"openid",clientId:"product",accounts:{clientId:"account",scopes:"openid"},
   customerBilling:{origin:"http://127.0.0.1:8792",tokenFile}};
 const cookie=sealCookie(config,"__Host-spitzli-account-session",{accessToken:"account"},now()+60).split(";")[0]!;
 let role="owner", count=0;
 const app=createConsole(config,async(url,init)=>{
   const headers=new Headers(init?.headers);
   if(url===config.coreOrigin+"/v1/account/organizations/42"){
     expect(headers.get("authorization")).toBe("Bearer account");
     return Response.json({id:"42",role,name:"Team & Co"});
   }
   expect(headers.get("authorization")).toBe("Bearer "+token);
   expect(url.startsWith("http://127.0.0.1:8792/v1/customer/organizations/42")).toBeTrue();
   count++;
   if(init?.method==="POST")return Response.json({url:"https://billing.stripe.com/p/session/demo"});
   return Response.json({subscriptions:[{id:"123",name:"Team <Pro>",interval:"month",amount:900,currency:"eur",
     status:"active",limits:{seats:8},end:1800000000,portal:true}],
     invoices:[{name:"Team <Pro>",start:1780000000,end:1790000000,due:1791000000,settled:true,amount:900,currency:"eur"}]});
 });
 const browser=await chromium.launch();
 try{
   expect((await app(new Request(origin+path))).status).toBe(303);
   const get=()=>app(new Request(origin+path,{headers:{cookie}}));
   role="member"; expect((await get()).status).toBe(403); expect(count).toBe(0);
   role="owner";
   const body=await (await get()).text();
   expect(body).toContain("Team &lt;Pro&gt;");expect(body).not.toContain(token);
   const page=await browser.newPage({viewport:{width:390,height:840}});
   await page.route("**/*",async route=>{
     const r=route.request();
     if(!r.url().startsWith(origin+"/"))return route.abort();
     const response=await app(new Request(r.url(),{method:r.method(),body:r.postData(),headers:{...r.headers(),cookie,"accept-language":"de"}}));
     return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
   });
   await page.goto(origin+path);
   expect(await page.getByText("Abrechnungsverlauf").count()).toBe(1);
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
   await page.getByRole("button",{name:"Zahlungsdaten verwalten"}).click({timeout:3000});
   await page.getByRole("link",{name:"Weiter zu Stripe"}).waitFor({timeout:3000});
   role="member";
   expect((await app(new Request(origin+path,{method:"POST",headers:{cookie,origin},body:new URLSearchParams("action=portal")}))).status).toBe(403);
 } finally {await browser.close();rmSync(dir,{recursive:true,force:true})}
});
