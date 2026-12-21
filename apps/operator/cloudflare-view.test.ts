import { secretFieldScript } from "./secret-field.js";
import { expect, test } from "bun:test";
import { chromium } from "playwright";
import { copyScript, withShell } from "../console/view.js";
import { cloudflarePage, cloudflareScript } from "./cloudflare-view.js";

const origin="https://operator.example.eu";
const route="/plugins/cloudflare/settings";
const first={id:"a".repeat(32),name:"one.example.eu",status:"active"};
const second={id:"b".repeat(32),name:"two.example.eu",status:"active"};
const settings={revision:2,etag:'"revision-2"',zone:first.id,suffix:"apps."+first.name,features:["address","records"],customToken:true};

test("Cloudflare settings escape all provider text and do not render credential fields from snapshots",async()=>{
  const data={...settings,zoneName:"<unsafe>",token:"private-fixture"};
  const response=cloudflarePage(data,"<csrf>","<status>",false);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const html=await response.text();
  expect(html).not.toContain("private-fixture");
  expect(html).not.toContain('data-drawer');
  expect(html).toContain("&lt;unsafe&gt;");
  expect(html).toContain("&lt;csrf&gt;");
  expect(html).toContain("&lt;status&gt;");
  expect(html).toContain('type="password" name="token" autocomplete="new-password"');
  expect(html).toContain('value="&quot;revision-2&quot;"');
  expect(html).toContain('value="'+first.id+'"');
});

test("Cloudflare zone selection, connection check and token reset keep all drafts in the operator form",async()=>{
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage({locale:"en",viewport:{width:390,height:900}});
    page.setDefaultTimeout(4500);
    const calls:unknown[]=[];
    const pending=Promise.withResolvers<void>();
    const resumed=Promise.withResolvers<void>();
    const requests:string[]=[];
    const errors:string[]=[];
    page.on("pageerror",error=>errors.push(error.message));
    const app=withShell({operator:true,accounts:false,updates:false},()=>Promise.resolve(cloudflarePage(settings,"csrf-fixture","Connected",false)));
    let submitted:URLSearchParams|undefined;
    await page.route("**/*",async intercepted=>{
      const req=intercepted.request();
      const url=new URL(req.url());
      requests.push(req.url());
      if(url.origin!==origin) return intercepted.abort();
      if(url.pathname==="/cloudflare-settings.js")return intercepted.fulfill({contentType:"text/javascript",body:cloudflareScript});
      if(url.pathname==="/copy.js")return intercepted.fulfill({contentType:"text/javascript",body:copyScript+secretFieldScript});
      if(req.method()==="POST"){
        if(url.pathname===route){
          submitted=new URLSearchParams(req.postData()??"");
          return intercepted.fulfill({status:200,body:"done"});
        }
        expect(req.headers()["x-csrf-token"]).toBe("csrf-fixture");
        const data=JSON.parse(req.postData()??"{}") as {token?:string};
        calls.push(data);
        if(url.pathname==="/plugins/cloudflare/zones.json"){
          if(data.token==="old-fixture"){
            await pending.promise;
            await intercepted.fulfill({json:{zones:[first]}}).catch(()=>{});
            resumed.resolve();
            return;
          }
          if(data.token==="bad-fixture")return intercepted.fulfill({status:403,json:{error:"bad-fixture"}});
          return intercepted.fulfill({json:{zones:[second,first]}});
        }
        expect(url.pathname).toBe("/plugins/cloudflare/test.json");
        return intercepted.fulfill({json:{zone:second,dnsRead:true}});
      }
      const response=await app(new Request(req.url(),{headers:{"accept-language":"en"}}));
      return intercepted.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    await page.goto(origin+route);
    expect(await page.locator("#cloudflare-settings[data-refresh]").count()).toBe(0);
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>("#cf-zones")?.options.length===3);
    expect(await page.locator('#help-cloudflare a[href^="https://dash.cloudflare.com/"]').isVisible()).toBeTrue();
    expect(await page.locator("#help-zone a").isVisible()).toBeTrue();
    const token=page.locator("input[name=token]");
    const suffix=page.locator("input[name=suffix]");
    const zone=page.locator("input[name=zone]");
    const choice=page.locator("#cf-zones");
    expect(await token.inputValue()).toBe("");
    expect(await choice.inputValue()).toBe(first.id);
    expect(await suffix.inputValue()).toBe(settings.suffix);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
    const edit = page.locator('[aria-controls="credential-token"]');
    expect(await token.isDisabled()).toBeTrue();
    expect(await token.getAttribute("placeholder")).toBe("••••••••••••");
    expect(await token.inputValue()).toBe("");
    await edit.click();
    await token.fill("discard-fixture");
    await edit.click();
    expect(await token.inputValue()).toBe("");
    expect(await token.isDisabled()).toBeTrue();
    expect(await token.evaluate(el=>new FormData((el as HTMLInputElement).form!).has("token"))).toBeFalse();
    await edit.click();
    await token.fill("replacement-fixture");
    expect(await choice.isDisabled()).toBeTrue();
    expect(calls).toEqual([{}]);
    await page.locator("#cf-load").click();
    await choice.selectOption(second.id);
    expect(await zone.inputValue()).toBe(second.id);
    expect(await suffix.inputValue()).toBe(second.name);
    await suffix.fill("test."+second.name);
    await page.locator("#cf-test").click();
    await page.waitForFunction(()=>document.querySelector("#cf-test-status")?.textContent?.includes("verified"));
    expect(calls).toEqual([{}, {token:"replacement-fixture"},{token:"replacement-fixture",zone:second.id,suffix:"test."+second.name}]);
    await token.fill("old-fixture");
    const started=page.waitForRequest(r=>r.url().endsWith("/zones.json"));
    await page.locator("#cf-load").click();
    await started;
    await token.fill("bad-fixture");
    expect(await page.locator("#cf-test-status").innerText()).toBe("");
    await page.locator("#cf-load").click();
    await page.waitForFunction(()=>document.querySelector("#cf-zone-status")?.textContent?.includes("Request failed"));
    pending.resolve();
    await resumed.promise;
    expect(await choice.isDisabled()).toBeTrue();
    expect(await page.locator("#cf-zone-status").innerText()).toContain("Request failed");
    expect(await page.locator("body").innerText()).not.toContain("bad-fixture");
    await page.locator("input[name=useDeploymentToken]").check();
    expect(await token.inputValue()).toBe("");
    expect(await token.isDisabled()).toBeTrue();
    await page.locator("#cf-load").click();
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>("#cf-zones")?.options.length===3);
    expect(calls.at(-1)).toEqual({useDeploymentToken:true});
    expect(await suffix.inputValue()).toBe("test."+second.name);
    await page.locator("input[name=tunnel]").check();
    await Promise.all([page.waitForResponse(r=>r.request().method()==="POST"&&new URL(r.url()).pathname===route),page.locator('button[value="save"]').click()]);
    expect(submitted?.get("zone")).toBe(second.id);
    expect(submitted?.get("csrf")).toBe("csrf-fixture");
    expect(submitted?.get("etag")).toBe(settings.etag);
    expect(submitted?.get("action")).toBe("save");
    expect(submitted?.get("useDeploymentToken")).toBe("yes");
    expect(submitted?.has("token")).toBeFalse();
    expect(submitted?.get("tunnel")).toBe("yes");
    expect(errors).toEqual([]);
    expect(requests.every(url=>url.startsWith(origin+"/")&&!url.includes("fixture"))).toBeTrue();
  } finally {await browser.close()}
},20000);
