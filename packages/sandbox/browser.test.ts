import { test, expect } from "bun:test";
import { chromium } from "playwright";

test("the billing fixture works under self-only CSP and makes no upstream requests",async()=>{
  const bundle=await Bun.build({entrypoints:[import.meta.dir+"/src/index.ts"],target:"browser"});
  expect(bundle.success).toBeTrue();
  const js=await bundle.outputs[0]!.text();
  const browser=await chromium.launch();
  try{
    const tab=await browser.newPage();
    const unexpected:string[]=[];
    const origin="https://sandbox.example";
    await tab.route("**/*",route=>{
      const url=route.request().url();
      if(url===origin+"/")return route.fulfill({contentType:"text/html",headers:{"Content-Security-Policy":"default-src 'none'; script-src 'self'"},
        body:'<script type="module" src="/test.js"></script>'});
      if(url===origin+"/sdk.js")return route.fulfill({contentType:"text/javascript",body:js});
      if(url===origin+"/test.js")return route.fulfill({contentType:"text/javascript",body:`
        import {createSandbox,services} from "./sdk.js";
        const service=services.billing.find(s=>s.name==="Billing");
        const client=createSandbox({plugins:["billing"]}).context.client(service);
        const snapshot=await client.snapshot({inputJson:new TextEncoder().encode("{}")});
        document.title=JSON.parse(new TextDecoder().decode(snapshot.resultJson)).revision===1?"ready":"failed";
      `});
      unexpected.push(url);
      return route.abort();
    });
    await tab.goto(origin);
    await tab.waitForFunction(()=>document.title==="ready",null,{timeout:3000});
    expect(unexpected).toEqual([]);
  }finally{await browser.close()}
});
