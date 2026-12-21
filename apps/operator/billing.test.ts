import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { loadConfig, now, sealCookie, type Fetch } from "../console/auth.js";
import { createOperator, stepUpCookies } from "./server.js";
import { billingPath } from "./billing.js";

const origin = "https://staff.example", coreOrigin = "http://127.0.0.1:8090";
const policy = { enabled: true, installation_id: "123", grants: [], actions: ["snapshot", "audit", "invoices", "describe", "configure", "checkout"] };
const settings = { enabled: true, providers: ["stripe"], grace_days: 3, invoice_terms_days: 14, automation: null };

function fixture(basePath: string) {
  const dir = mkdtempSync(join(tmpdir(), "billing-operator-"));
  const file = join(dir, "config.json");
  writeFileSync(join(dir, "key"), randomBytes(32).toString("hex"), {mode:0o600});
  writeFileSync(file, JSON.stringify({origin, coreOrigin, basePath, issuer:origin, clientId:"staff",
    scopes:"openid", sessionKeyFile:"key"}));
  const config = loadConfig(file);
  const cookie = sealCookie(config, (basePath ? "__Secure-" : "__Host-") + "spitzli-operator-session",
    { csrf:"fixture",accessToken:"operator-token" }, now()+60, basePath || "/").split(";")[0]!;
  const mfa = stepUpCookies(config, "id.token.fixture").map(c => c.split(";")[0]).join("; ");
  const control = { named:true, writeStatus:200 };
  const writes: Request[] = [];
  const fetcher: Fetch = async (url, init) => {
    const req = new Request(url, init);
    expect(req.headers.get("authorization")).toBe("Bearer operator-token");
    expect(req.headers.has("cookie")).toBeFalse();
    expect(req.redirect).toBe("error");
    if (url === coreOrigin + "/v1/operator/plugins") return Response.json({items:[]});
    const action = new URL(url).pathname.split("/").pop();
    if (action === "policy" && req.method === "GET") return control.named
      ? Response.json({revision:2,policy}, {headers:{etag:'"2"'}}) : new Response(null,{status:403});
    if (action === "describe") return Response.json({available_providers:["stripe"],
      actions:{describe:{},snapshot:{},audit:{},invoices:{},configure:{type:"object"},checkout:{},cancel:{}}});
    if (action === "invoices") return Response.json({result:{first:{id:"inv-1",account:"9007199254740995",due:1742222222,receipt:"sensitive-receipt"}}});
    if (action === "audit") return Response.json({result:[{action:"<configure>",revision:42,actor:"private-actor",created_at:1742222222,operation_id:"private-operation"}]});
    if (action === "snapshot") {expect(await req.json()).toEqual({});return Response.json({revision:6, result:{settings,
      session_id:"no-session", url:"https://example.test/secret", client_secret:"no-secret"}});}
    writes.push(req);
    return Response.json({ url:"https://example.test/secret", client_secret:"no-secret" }, {status:control.writeStatus});
  };
  const app = createOperator(config,fetcher);
  const get = (path = billingPath, locale = "") => app(new Request(origin+basePath+path,
    {headers:{cookie,"accept-language":locale}}));
  const post = (values:Record<string,string>, step = false) => app(new Request(origin+basePath+billingPath,
    {method:"POST", headers:{cookie:cookie + (step ? "; "+mfa : ""), origin},
      body:new URLSearchParams({csrf:"fixture",policy_revision:"2",input:"{}",...values})}));
  return {app,get,post,control,writes,cookie,remove:()=>rmSync(dir,{recursive:true,force:true})};
}

for (const base of ["","/operator"]) {
  test("Billing policy, CSRF, named staff and scope at " + (base || "/"), async () => {
    const f = fixture(base);
    try {
      expect(await (await f.get("/plugins")).text()).toContain(`href="${base + billingPath}"`);
      expect((await f.app(new Request(origin + base + billingPath))).status).toBe(303);
      f.control.named=false;
      expect((await f.get()).status).toBe(403);
      expect((await f.post({action:"configure",confirm:"configure"})).status).toBe(403);
      f.control.named=true;
      const html = await (await f.get()).text();
      expect(html).toContain('<html lang="en"');
      expect(html).not.toContain("Billing operations");
      expect(html).not.toContain("Apply to this installation");
      expect(await (await f.get(billingPath+"?view=advanced")).text()).toContain("Billing operations");
      expect(html).not.toContain('value="cancel"');
      expect(html).not.toContain("operator-token");
      const save = {action:"policy",input:JSON.stringify(policy),confirm:"policy"};
      expect((await f.post(save)).status).toBe(403);
      expect((await f.post({...save,csrf:"other"},true)).status).toBe(403);
      expect((await f.post({...save,policy_revision:"1"},true)).status).toBe(409);
      expect((await f.post({action:"cancel",confirm:"cancel"})).status).toBe(403);
      expect((await f.post({action:"checkout"})).status).toBe(400);
      expect((await f.post({action:"configure",confirm:"configure",input:'{"client_secret":"oops"}'})).status).toBe(400);
      expect(f.writes).toHaveLength(0);
      expect((await f.post(save,true)).headers.get("location")).toBe(base+billingPath);
      expect(f.writes[0]!.method).toBe("PUT");
      expect(f.writes[0]!.headers.get("if-match")).toBe('"2"');
      expect(f.writes[0]!.headers.get("x-spitzli-step-up")).toBe("id.token.fixture");
      expect(await f.writes[0]!.json()).toEqual(policy);
      const data = await (await f.post({action:"snapshot"})).text();
      expect(data).toContain("invoice_terms_days");
      for (const word of ["no-session","no-secret","example.test/secret"]) expect(data).not.toContain(word);
      f.control.writeStatus=503;
      const denied = await f.post({action:"checkout",confirm:"checkout"});
      expect(denied.status).toBe(503);
      expect(await denied.text()).not.toContain("no-secret");
      expect(f.writes[1]!.headers.has("x-spitzli-step-up")).toBeFalse();
    } finally {f.remove();}
  });
}

test("Mounted German billing settings form submits one confirmed revision", async () => {
  const f = fixture("/operator");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({locale:"de"});
    page.setDefaultTimeout(1800);
    await page.route("**/*",async route=>{
      const req=route.request();
      if (new URL(req.url()).origin!==origin) return route.abort();
      const response=await f.app(new Request(req.url(), {method:req.method(), body:req.postData(),
        headers:{...req.headers(),cookie:f.cookie,"accept-language":"de"}}));
      if (response.status===303) return route.fulfill({status:204});
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    await page.goto(origin+"/operator"+billingPath);
    await page.getByRole("link",{name:"Erweitert"}).click();
    await page.getByRole("combobox").selectOption("configure");
    await page.getByRole("button",{name:"Schema laden"}).click();
    const area=page.getByLabel("Anfrage als JSON");
    const input=JSON.parse(await area.inputValue()) as {data:typeof settings;expected_revision:number;operation_id:string};
    expect(input.data).toEqual(settings);
    expect(input.expected_revision).toBe(6);
    expect(input.operation_id).toMatch(/^[a-f0-9]{32}$/);
    expect(f.writes).toHaveLength(0);
    input.data.grace_days=7;
    await area.fill(JSON.stringify(input));
    await page.getByLabel("Aktion bestätigen",{exact:false}).check();
    const submitted=page.waitForResponse(r=>r.request().method()==="POST");
    await page.getByRole("button",{name:/Aktion ausführen/}).click();
    expect((await submitted).status()).toBe(204);
    expect(f.writes).toHaveLength(1);
    expect(await f.writes[0]!.json()).toEqual(input);
  } finally {await browser.close();f.remove();}
});

test("Guided billing settings preserve provider selections and check revisions",async()=>{
 const f=fixture("/operator");
 try{
   const data={action:"preferences",terms:"21",grace:"5",version:"6",enabled:"on"};
   expect((await f.post({...data,version:"5"})).status).toBe(409);
   expect((await f.post({...data,terms:"400"})).status).toBe(400);
   const warning=await f.post({...data,enabled:""});
   expect(await warning.text()).toContain("Disable billing?");
   expect((await f.post({...data,enabled:"",confirm:"disable",version:"5"})).status).toBe(409);
   expect(f.writes).toHaveLength(0);
   expect((await f.post(data)).status).toBe(303);
   const payload=await f.writes[0]!.json() as {data:unknown};
   expect(payload.data).toEqual({...settings,invoice_terms_days:21,grace_days:5});
   expect((await f.post({...data,enabled:"",confirm:"disable"})).status).toBe(303);
   expect((await f.writes[1]!.json() as {data:{enabled:boolean}}).data.enabled).toBeFalse();
 }finally{f.remove()}
});

test("Billing tabs load records and activity without showing raw data or writing", async()=>{
  const f=fixture("/operator");
  try {
    expect((await f.get(billingPath+"?view=unknown")).status).toBe(404);
    const invoices=await (await f.get(billingPath+"?view=invoices")).text();
    expect(invoices).toContain("inv-1");
    expect(invoices).toContain("9007199254740995");
    expect(invoices).not.toContain("sensitive-receipt");
    const audit=await (await f.get(billingPath+"?view=audit")).text();
    expect(audit).toContain("&lt;configure&gt;");
    expect(audit).not.toContain("private-actor");
    expect(audit).not.toContain("private-operation");
    expect(audit).not.toContain("Request JSON");
    expect(f.writes).toHaveLength(0);
  } finally {f.remove()}
});
