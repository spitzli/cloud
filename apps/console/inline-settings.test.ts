import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { createOperator } from "../operator/server.js";
import { createConsole } from "./server.js";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";

test("account settings stay inline on both panels after loading scripts and saving",async()=>{
  const origin="https://console.example.eu";
  const scopes="openid email profile urn:zitadel:iam:org:project:id:zitadel:aud";
  const browser=await chromium.launch();
  try {
    for(const operator of [true,false]){
      const config:ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),
        bind:"127.0.0.1",port:3000,clientId:"staff",scopes,...(operator?{basePath:"/operator"}:{accounts:{clientId:"account",scopes}})};
      const prefix=operator?"/operator":"/account";
      const cookie=sealCookie(config,operator?"__Secure-spitzli-operator-session":"__Host-spitzli-account-session",
        {accessToken:"fixture",...(operator?{csrf:"fixture"}:{})},now()+120,operator?prefix:"/").split(";")[0]!;
      let firstName="Test";
      const fetcher:Fetch=(url,init)=>{
        if(url.endsWith("/userinfo"))return Promise.resolve(Response.json({name:"Test Account"}));
        if(url.endsWith("/profile")){
          if(init?.method==="PUT"&&typeof init.body==="string")firstName=(JSON.parse(init.body) as {firstName:string}).firstName;
          return Promise.resolve(Response.json({profile:{firstName,lastName:"Account",displayName:"Test Account"}}));
        }
        return Promise.resolve(Response.json({result:[]}));
      };
      const app=operator?createOperator(config,fetcher):createConsole(config,fetcher);
      const page=await browser.newPage({locale:"en",colorScheme:"dark"});
      page.setDefaultTimeout(5000);
      await page.route("**/*",async route=>{
        const req=route.request();
        if(new URL(req.url()).origin!==origin)return route.abort();
        let response=await app(new Request(req.url(),{method:req.method(),headers:{...req.headers(),cookie},body:req.postData()}));
        if(req.method()==="POST"){
          expect(response.status).toBe(303);
          const target=response.headers.get("location");
          expect(target).toBe(prefix+"/settings?saved=1");
          response=await app(new Request(origin+target,{headers:{cookie}}));
        }
        return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
      });
      for(const width of [1440,390]){
        await page.setViewportSize({width,height:920});
        await page.goto(origin+prefix+"/settings");
        const profile=page.locator(".account-profile");
        expect(await profile.locator('input[name=firstName]').isVisible()).toBeTrue();
        expect(await page.locator("main dialog,main .sz-dialog-trigger").count()).toBe(0);
        const sections=page.locator(".security-sections details");
        expect(await sections.count()).toBe(5);
        for(const section of await sections.all()){
          await section.locator("summary").click();
          expect(await section.evaluate(el=>(el as HTMLDetailsElement).open)).toBeTrue();
          expect(await page.locator("dialog[open]").count()).toBe(0);
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
          await section.locator("summary").click();
        }
        if(process.env.INLINE_SETTINGS_DIR)await page.screenshot({path:process.env.INLINE_SETTINGS_DIR+"/"+prefix.slice(1)+width+".png",fullPage:true});
        await profile.locator("input[name=firstName]").fill("Test"+width);
        await profile.getByRole("button",{name:"Save"}).click();
        await page.locator(".security-sections [role=status]").waitFor();
        expect(await profile.locator("input[name=firstName]").inputValue()).toBe("Test"+width);
        expect(await page.locator("dialog[open]").count()).toBe(0);
      }
      await page.close();
    }
  }finally{await browser.close()}
},25000);
