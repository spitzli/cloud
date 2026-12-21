import { chromium } from "playwright";
import { page, withShell } from "../console/view.js";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { createOperator } from "./server.js";
import { credentialPanel, prepareStripe, stripeBootstrap, stripeSettingsPath } from "./stripe-bootstrap.js";
import { stripePath, stripeCallback } from "./stripe.js";

const origin="https://console.example.eu";
const initial={account:"acct_direct",api_key:"sk_test_fixture",webhook_secret:"whsec_fixture"};
function fixture() {
  const root=mkdtempSync(join(tmpdir(),"stripe-bootstrap-"));
  const p={state:join(root,"sealed"),runtime:join(root,"current"),key:join(root,"key")};
  writeFileSync(p.key,randomBytes(32));
  const service=join(root,"operator");
  writeFileSync(service,randomBytes(32).toString("hex"),{mode:0o600});
  prepareStripe(p);
  const config:ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",clientId:"staff",scopes:"openid",key:randomBytes(32),
    port:3002,bind:"127.0.0.1",stripeLive:true,stripePlugin:{origin:"http://127.0.0.1:8790",tokenFile:service},basePath:"/operator"};
  const session={accessToken:"fixture",csrf:"fixture"};
  const control={id:"acct_direct",rejected:-1,lost:0,reads:0};
  const read=()=>JSON.parse(readFileSync(p.runtime,"utf8")) as typeof initial & {configured:boolean;revision:number;connect?:{client_id:string;redirect_uri:string}};
  const status=()=>{
    const active=read();
    return {account:active.account,environment:"test",configured:active.configured,bootstrap_revision:active.revision,connect:!!active.connect};
  };
  const fetcher:Fetch=(url,init)=>{
    expect(url).toBe("https://api.stripe.com/v1/account");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toMatch(/^Basic /);
    control.reads++;
    return Promise.resolve(Response.json({object:"account",id:control.id}));
  };
  const call=(name:string)=>{
    const info=status();
    if(control.lost>0){control.lost--;return Promise.reject(new Error("network interrupted"))}
    expect(name).toBe("status");
    return Promise.resolve(info.bootstrap_revision===control.rejected ? new Response(null,{status:503}) : Response.json(info));
  };
  const ctx={config,session,fetcher,call,path:stripePath,callback:"/operator"+stripeCallback};
  const api=(method:string,body?:object,match='"stripe-bootstrap-'+read().revision+'"',site=origin,csrf=session.csrf)=>
    stripeBootstrap({...ctx,request:new Request(origin+stripeSettingsPath,{method,headers:{origin:site,"content-type":"application/json","if-match":match,
      "x-csrf-token":csrf},body:body?JSON.stringify(body):undefined})},p);
  const post=(body:Record<string,string>)=>{
    const form=new FormData();
    for(const [k,v] of Object.entries({csrf:session.csrf,etag:'"stripe-bootstrap-'+read().revision+'"',...body}))form.set(k,v);
    return stripeBootstrap({...ctx,form,request:new Request(origin+stripePath,{method:"POST",headers:{origin}})},p);
  };
  const render=()=>credentialPanel(config,session.csrf,stripePath,ctx.callback,status(),null,p);
  return {api,post,render,p,config,session,read,control,close:()=>rmSync(root,{recursive:true,force:true})};
}

test("Stripe setup is available before credentials, validates the account and keeps secrets write-only",async()=>{
  const f=fixture();
  try {
    expect(f.render()).toContain('name="api_key"');
    expect(f.render()).toContain(origin+"/operator"+stripeCallback);
    expect(f.render()).toContain(origin+"/webhooks/stripe");
    expect(f.render()).not.toContain('name="checkout"');
    const before=await f.api("GET");
    expect(before.status).toBe(200);
    expect(before.headers.get("etag")).toBe('"stripe-bootstrap-0"');
    expect((await f.api("POST",{account:initial.account,api_key:initial.api_key})).status).toBe(200);
    expect(f.read().configured).toBeFalse();
    expect((await f.post({...initial,action:"stripe-save"})).status).toBe(303);
    expect(f.read().revision).toBe(1);
    expect(statSync(f.p.runtime).mode&0o777).toBe(0o600);
    const output=[f.render(),readFileSync(f.p.state,"utf8"),await (await f.api("GET")).text()].join("");
    expect(output).not.toContain(initial.api_key);
    expect(output.match(/disabled placeholder="••••••••••••"/g)).toHaveLength(2);
    expect(output).not.toContain(initial.webhook_secret);
    expect(output).toContain('name="action" value="stripe-save"');
    expect((await f.api("PUT",{api_key:"rk_test_rotated"})).status).toBe(200);
    expect(f.render()).toContain("stripe-rollback");
    prepareStripe(f.p);
    expect(f.read().api_key).toBe("rk_test_rotated");
    expect((await f.api("PUT",{rollback:true})).status).toBe(200);
    expect(f.read().api_key).toBe(initial.api_key);
    expect(f.read().revision).toBe(3);
  } finally {f.close()}
});

test("Stripe refuses live credentials, alternate destinations, stale revisions and unverified changes",async()=>{
  const f=fixture();
  try {
    expect((await f.api("PUT",{...initial,api_key:"sk_live_fixture"})).status).toBe(400);
    expect((await f.api("PUT",{...initial,redirect_uri:"https://other.invalid"})).status).toBe(400);
    expect((await f.api("PUT",initial,undefined,"https://other.invalid")).status).toBe(403);
    expect((await f.api("PUT",initial,undefined,origin,"wrong")).status).toBe(403);
    expect((await f.api("PUT",initial,'"stripe-bootstrap-1"')).status).toBe(412);
    expect(f.control.reads).toBe(0);
    f.control.id="acct_wrong";
    expect((await f.api("PUT",initial)).status).toBe(422);
    f.control.id=initial.account;
    f.control.rejected=1;
    expect((await f.api("PUT",initial)).status).toBe(503);
    expect(f.read().configured).toBeFalse();
    expect(f.read().revision).toBe(2);
    f.control.rejected=4;
    expect((await f.api("PUT",initial)).status).toBe(200);
    expect((await f.api("PUT",{webhook_secret:"whsec_rejected"})).status).toBe(503);
    expect(f.read().revision).toBe(5);
    expect(f.read().webhook_secret).toBe(initial.webhook_secret);
  } finally {f.close()}
});

test("Stripe Connect uses platform verification, derives callback and pins account and connection type",async()=>{
  const f=fixture();
  try {
    const data={...initial,client_id:"ca_fixture",account:"acct_connected"};
    expect((await f.api("PUT",data)).status).toBe(200);
    expect(f.read().connect?.redirect_uri).toBe(origin+"/operator"+stripeCallback);
    expect((await f.api("PUT",{account:"acct_other",api_key:"sk_test_other"})).status).toBe(400);
    expect((await f.api("PUT",{client_id:"",api_key:"sk_test_other"})).status).toBe(400);
    expect(f.read().account).toBe(data.account);
  } finally {f.close()}
});

test("Stripe JSON bootstrap route rejects unauthenticated and unauthorized callers",async()=>{
  const f=fixture();
  try {
    const app=createOperator(f.config,()=>Promise.resolve(Response.json({namedStaff:false})));
    const url=origin+"/operator"+stripeSettingsPath;
    expect((await app(new Request(url))).status).toBe(303);
    const cookie=sealCookie(f.config,"__Secure-spitzli-operator-session",f.session,now()+60,"/operator").split(";")[0]!;
    expect((await app(new Request(url,{headers:{cookie}}))).status).toBe(403);
  } finally {f.close()}
});

test("an ambiguous reload retries status only and never feeds the provider a stale revision",async()=>{
  const f=fixture();
  try {
    f.control.lost=1;
    expect((await f.api("PUT",initial)).status).toBe(200);
    expect(f.read().revision).toBe(1);
    f.control.lost=2;
    const pending=await f.api("PUT",{api_key:"sk_test_rotation"});
    expect(pending.status).toBe(503);
    expect(await pending.text()).not.toContain("sk_test_rotation");
    expect(f.read().revision).toBe(3);
    expect(f.read().api_key).toBe(initial.api_key);
    expect(f.control.reads).toBe(2);
    expect((await f.api("GET")).headers.get("etag")).toBe('"stripe-bootstrap-3"');
    expect(f.render()).not.toContain("stripe-rollback");
    prepareStripe(f.p);
    expect(f.read().api_key).toBe(initial.api_key);
  } finally {f.close()}
});

test("an unconfirmed first setup restores a disabled sandbox on restart",async()=>{
  const f=fixture();
  try {
    f.control.lost=2;
    expect((await f.api("PUT",initial)).status).toBe(503);
    expect(f.read().configured).toBeFalse();
    expect(f.read().revision).toBe(2);
    prepareStripe(f.p);
    expect(f.read().configured).toBeFalse();
    expect(readFileSync(f.p.runtime,"utf8")).not.toContain(initial.api_key);
  } finally {f.close()}
});

test("Stripe sandbox setup links fit the operator page in both languages", async () => {
  const browser = await chromium.launch();
  const f = fixture();
  try {
    const app = withShell({ operator: true, accounts: false, updates: false }, () => Promise.resolve(page("Stripe", f.render())));
    const tab = await browser.newPage();
    await tab.route("**/*", async intercept => {
      const url = new URL(intercept.request().url());
      if (url.origin !== origin) return intercept.abort();
      const response = await app(new Request(url, {headers: {"accept-language": url.searchParams.get("lang") || "en"}}));
      return intercept.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    for (const width of [390, 1440]) {
      await tab.setViewportSize({width, height: 900});
      for (const lang of ["en", "de"]) {
        await tab.goto(origin + stripePath + "?lang=" + lang);
        expect(await tab.locator("#stripe-webhook").inputValue()).toBe(origin+"/webhooks/stripe");
        expect(await tab.locator("#stripe-callback").isVisible()).toBeFalse();
        await tab.locator(".stripe-connect summary").click();
        expect(await tab.locator("#stripe-callback").inputValue()).toBe(origin+"/operator"+stripeCallback);
        for (const field of ["key", "connect", "webhook"]) {
          expect(await tab.locator(`#help-${field} a[href^="https://dashboard.stripe.com/"]`).isVisible()).toBeTrue();
        }
        expect(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTrue();
      }
    }
  } finally {
    f.close();
    await browser.close();
  }
});
