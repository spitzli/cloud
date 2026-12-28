import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { copyScript, withShell } from "../console/view.js";
import { operatorIam, operatorJoin } from "./operator-iam.js";

const origin="https://operator.example.eu";
const config:ConsoleConfig={origin,issuer:origin,coreOrigin:"http://127.0.0.1:8090",basePath:"/operator",
  scopes:"openid",key:randomBytes(32),port:3002,bind:"127.0.0.1",clientId:"staff"};
const session={accessToken:"access-fixture",csrf:"csrf-fixture"};
const serviceToken="opsa_"+"a".repeat(64);
const invite={action:"invite",email:"alex@example.eu",role:"support"};
function fixture(){
  const permissions=["operator.console.read","operator.customers.read","operator.billing.write","operator.iam.manage","operator.instances.reveal"];
  const data={revision:8,canManage:true,canRead:true,canAudit:true,permissions,
    roles:[{id:"owner",builtin:true,name:"Owner",permissions},{id:"support",builtin:true,name:"Support",permissions:permissions.slice(0,2)},
      {id:"limited",builtin:false,name:"QA <Limited>",permissions:permissions.slice(0,2),deny:["operator.billing.write"]}],
    members:[{subject:"9007199254740998",email:"anna@example.eu",role:"owner",permissions,groups:[]},
      {subject:"9007199254740999",email:"sam@example.eu",role:"support",permissions:permissions.slice(0,2),groups:["rotation"],deny:["operator.billing.write"]}],
    groups:[{name:"Support rotation",id:"rotation",role:"limited"}],
    services:[{id:"reports",name:"Monthly reports",expiresAt:1893456000,permissions:["operator.billing.read"]}],
    invitations:[{id:"9287",email:"tom@example.eu",expiresAt:1893456000,role:"support"}],
    audit:[{actor:"anna@example.eu",action:"group",target:"Support rotation",at:1797753600}],
  };
  const writes:Request[]=[];
  let fail=false;
  const fetcher:Fetch=(url,init)=>{
    const req=new Request(url,init);
    expect(req.headers.get("authorization")).toBe("Bearer access-fixture");
    expect(req.redirect).toBe("error");
    expect(req.headers.has("cookie")).toBeFalse();
    if(req.method==="GET")return Promise.resolve(Response.json(data));
    writes.push(req);
    if(req.method==="POST"&&!fail&&typeof init?.body==="string"&&/\b(service|rotateService)\b/.test(init.body)) {
      return Promise.resolve(Response.json({token:serviceToken,debug:"provider-canary"}));
    }
    return Promise.resolve(fail?Response.json({error:"private-response"},{status:403}):Response.json({token:"once-fixture"}));
  };
  const app=withShell({operator:true,accounts:false,updates:false,fallbackLocale:()=>"en"},async r=>{
    const route=new URL(r.url).pathname;
    if(route==="/copy.js")return new Response(copyScript,{headers:{"content-type":"application/javascript"}});
    const form=r.method==="POST"?await r.formData():undefined;
    return (route==="/iam/join"?operatorJoin:operatorIam)(config,fetcher,r,session,
      r.headers.has("x-test-mfa")?undefined:"step-up-fixture",form);
  });
  const post=(params:Record<string,string>,opts:{join?:boolean;origin?:string;mfa?:boolean}={})=>
    app(new Request(origin+(opts.join?"/iam/join":"/iam"),{method:"POST",
      headers:{origin:opts.origin??origin,...(opts.mfa===false?{"x-test-mfa":"absent"}:{})},
      body:new URLSearchParams({csrf:session.csrf,revision:"8",...params})}));
  return {app,post,data,writes,deny:()=>{fail=true}};
}

test("IAM preview is read only and confirmed invites use fresh MFA and the reviewed revision",async()=>{
  const f=fixture();
  const review=await f.post({...invite,action:"preview"});
  const html=await review.text();
  expect(html).toContain("View customers");
  expect(html).not.toContain("Manage billing");
  expect(html).not.toContain("step-up-fixture");
  expect((await f.post(invite,{mfa:false})).status).toBe(403);
  expect((await f.post({...invite,revision:"7"})).status).toBe(409);
  expect((await f.post({...invite,csrf:"wrong"})).status).toBe(403);
  expect((await f.post(invite,{origin:"https://other.example.eu"})).status).toBe(403);
  expect((await f.post({...invite,role:"owner",expiresAt:"2099-12-01T12:00"})).status).toBe(400);
  expect(f.writes).toHaveLength(0);
  const receipt=await f.post(invite);
  expect(receipt.headers.get("cache-control")).toContain("no-store");
  const content=await receipt.text();
  expect(content).toContain(origin+"/operator/iam/join");
  expect(content).toContain('value="once-fixture"');
  expect(content).not.toMatch(/(?:href|action)="[^"]*once-fixture/);
  const write=f.writes[0]!;
  expect(write.url).toBe(config.coreOrigin+"/v1/operator/iam");
  expect(write.headers.get("x-spitzli-step-up")).toBe("step-up-fixture");
  expect(write.headers.get("if-match")).toBe('"8"');
  expect(await write.json()).toEqual(invite);
});

test("IAM limits management, audit visibility and ambiguous edits",async()=>{
  const f=fixture();
  const get=(tab:string)=>f.app(new Request(origin+"/iam?tab="+tab));
  expect((await f.post({action:"group",id:"rotation",name:"Duplicate",role:"support"})).status).toBe(400);
  f.data.canManage=false;
  const roles=await (await get("roles")).text();
  expect(roles).toContain("QA &lt;Limited&gt;");
  expect(roles).not.toContain('name="action" value="role"');
  expect((await f.post(invite)).status).toBe(403);
  f.data.canRead=false;
  expect((await get("team")).status).toBe(403);
  expect(await (await get("activity")).text()).not.toContain("sam@example.eu");
  f.data.canAudit=false;
  expect((await get("activity")).status).toBe(403);
  expect(f.writes).toHaveLength(0);
});

test("IAM posts explicit allow, deny, suspension and access changes without coercing subject IDs",async()=>{
  const f=fixture();
  const subject=f.data.members[1]!.subject;
  const commands=[{action:"suspend",subject},{action:"reactivate",subject},
    {action:"member",subject,role:"support",groups:"rotation",expiresAt:"2030-01-01T00:00"},
    {action:"role",id:"ops",name:"Ops","permission.operator.customers.read":"allow","permission.operator.billing.write":"deny"}] as const;
  for(const command of commands)expect((await f.post(command)).status).toBe(303);
  const results=await Promise.all(f.writes.map(req=>req.json()));
  expect(results).toEqual([commands[0],commands[1],{action:"member",subject,role:"support",groups:["rotation"],expiresAt:1893456000},
    {action:"role",id:"ops",name:"Ops",permissions:["operator.customers.read"],deny:["operator.billing.write"]}]);
});

test("invitation acceptance never reflects the code or provider errors",async()=>{
  const f=fixture();
  const req={token:"invite-fixture"};
  expect((await f.post(req,{join:true,mfa:false})).headers.get("location")).toBe("/settings");
  const write=f.writes[0]!;
  expect(write.url).toBe(config.coreOrigin+"/v1/operator/iam/accept");
  expect(await write.json()).toEqual(req);
  expect(write.headers.has("x-spitzli-step-up")).toBeFalse();
  f.deny();
  const failure=await f.post(req,{join:true});
  const html=await failure.text();
  expect(failure.status).toBe(403);
  expect(html).not.toContain("private-response");
  expect(html).not.toContain(req.token);
  expect(html).toContain('name="token"');
});

test("team, groups and custom roles stay inline at mobile and desktop widths",async()=>{
  const f=fixture(),browser=await chromium.launch();
  try{
    const tab=await browser.newPage({locale:"en",colorScheme:"dark"});
    tab.setDefaultTimeout(4500);
    await tab.route("**/*",async route=>{
      const req=route.request();
      if(new URL(req.url()).origin!==origin)return route.abort();
      const response=await f.app(new Request(req.url(),{method:req.method(),headers:req.headers(),body:req.postData()}));
      return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
    });
    for(const width of [390,1440]){
      await tab.setViewportSize({width,height:900});
      for(const name of ["team","groups","roles","services","activity"]){
        await tab.goto(origin+"/iam?tab="+name);
        if(name!=="activity")await tab.locator(".oi-create summary").click();
        if(name==="team"){
          await tab.locator(".oi-entry summary .oi-line").last().click();
          expect(await tab.getByRole("heading",{name:"Effective permissions"}).isVisible()).toBeTrue();
        }
        expect(await tab.locator("dialog").count()).toBe(0);
        expect(await tab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTrue();
      }
    }
    await tab.goto(origin+"/iam");
    await tab.getByText("Invite operator",{exact:true}).click();
    await tab.locator('[name="email"]').fill(invite.email);
    await tab.locator(".oi-create select").selectOption("support");
    await tab.getByRole("button",{name:"Review access"}).click();
    expect(f.writes).toHaveLength(0);
    await tab.getByRole("button",{name:"Create invitation"}).click();
    expect(await tab.locator("#oi-code").inputValue()).toBe("once-fixture");
    expect(f.writes).toHaveLength(1);
  }finally{await browser.close()}
});

test("IAM limits the number of expanded editors and keeps navigation free of unrelated input",async()=>{
  const f=fixture();
  const member=f.data.members[1]!;
  for(let n=0;n<21;n++)f.data.members.push({...member,email:"user"+n+"@example.eu",subject:String(n)});
  const first=await (await f.app(new Request(origin+"/iam?extra=unrelated"))).text();
  expect(first).toContain("?tab=team&amp;members=2#oi-members");
  expect(first).not.toContain("unrelated");
  expect(first).not.toContain("user20@example.eu");
  const second=await (await f.app(new Request(origin+"/iam?members=2"))).text();
  expect(second).toContain("user20@example.eu");
  expect(second).not.toContain("user0@example.eu");
  expect(second).toContain("?tab=team&amp;members=1#oi-members");
});

test("time-limited invitations omit viewer sessions and distinguish explicit denies",async()=>{
  const f=fixture();
  const role=f.data.roles.find(r=>r.id==="limited")!;
  role.permissions.push("operator.viewer.access");
  const html=await (await f.post({...invite,action:"preview",role:"limited",expiresAt:"2099-12-01T12:00"})).text();
  expect(html).toContain("View customers");
  expect(html).not.toContain("Use the approved database viewer");
  expect(html).toContain("Denied permissions");
  expect(html.indexOf("Manage billing")).toBeGreaterThan(html.indexOf("Denied permissions"));
  expect(f.writes).toHaveLength(0);
});

test("service accounts require an owner, recent MFA, narrow scopes and a bounded lifetime",async()=>{
  const f=fixture();
  const url=origin+"/iam?tab=services";
  const get=()=>f.app(new Request(url));
  const owner=await (await get()).text();
  for(const area of ["billing","offerings","instances"])expect(owner).toContain("/v1/operator/automation/"+area);
  expect(owner).toContain("Billing summary only");
  expect(owner).not.toContain("operator.iam.manage");
  const expiresAt=new Date(Date.now()+86400000).toISOString().slice(0,16);
  const grant={id:"automation",name:"Nightly reports",permissions:"operator.billing.read",expiresAt,action:"service"};
  expect((await f.post({...grant,expiresAt:"2099-12-01T12:00"})).status).toBe(400);
  expect((await f.post({...grant,permissions:"operator.stripe.read"})).status).toBe(400);
  expect((await f.post({...grant,permissions:"operator.billing.write"})).status).toBe(400);
  expect((await f.post(grant,{mfa:false})).status).toBe(403);
  f.data.canManage=false;
  expect((await get()).status).toBe(403);
  expect((await f.post(grant)).status).toBe(403);
  expect(f.writes).toHaveLength(0);
  f.data.canManage=true;
  const receipt=await f.post(grant);
  expect(receipt.headers.get("cache-control")).toContain("no-store");
  const html=await receipt.text();
  expect(html.split(serviceToken)).toHaveLength(2);
  expect(html).not.toContain("provider-canary");
  expect(html).not.toContain("Nightly reports");
  expect(html).not.toMatch(/(?:href|action)="[^"]*opsa_/);
  const seconds=Date.parse(expiresAt+"Z")/1000;
  expect(await f.writes[0]!.json()).toEqual({...grant,permissions:[grant.permissions],expiresAt:seconds});
  const rotate={action:"rotateService",id:"reports",expiresAt};
  expect(await (await f.post(rotate)).text()).toContain(serviceToken);
  expect(await f.writes[1]!.json()).toEqual({...rotate,expiresAt:seconds});
  expect((await f.post({action:"removeService",id:"reports"})).headers.get("location")).toBe("/iam?tab=services&saved=1");
  expect(await f.writes[2]!.json()).toEqual({action:"removeService",id:"reports"});
  expect(await (await get()).text()).not.toContain(serviceToken);
});

test("an expired MFA session prompts sign-in before entering invitation details",async()=>{
  const f=fixture();
  const response=await f.app(new Request(origin+"/iam",{headers:{"x-test-mfa":"absent"}}));
  const html=await response.text();
  expect(html).toContain("Sign in again with MFA before preparing an invitation.");
  expect(html).toContain('href="/login?next=%2Fiam"');
  expect(html).not.toContain('name="email"');
  expect(f.writes).toHaveLength(0);
});
