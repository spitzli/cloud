import { test, expect } from "bun:test";
import { createConsole } from "./server.js";
import { createOperator } from "../operator/server.js";
import { now, sealCookie, type ConsoleConfig, type Fetch } from "./auth.js";
import { randomBytes } from "node:crypto";

const json=(data:unknown,init?:ResponseInit)=>Promise.resolve(Response.json(data,init));
const origin="https://console.example.eu";
const scopes="openid email profile urn:zitadel:iam:org:project:id:zitadel:aud";
test.each([true,false])("self-service keeps account and staff sessions separate, staff=%s",async staff=>{
  const config:ConsoleConfig={issuer:origin,origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),port:3000,bind:"127.0.0.1",scopes,clientId:"operator",...(staff?{basePath:"/operator"}:{accounts:{clientId:"account",scopes}})};
  const calls:string[]=[];
  const fetcher:Fetch=(url,init)=>{
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    if(url.endsWith("/userinfo"))return json({name:"Test"});
    expect(url.startsWith(origin+"/auth/v1/users/me/")).toBeTrue();
    if(init?.method==="PUT"||init?.method==="DELETE")calls.push(url);
    if(url.endsWith("/auth_factors/otp")) return json({
      secret:"JBSWY3DPEHPK3PXP",url:"otpauth://totp/Example:demo%40example.eu?secret=JBSWY3DPEHPK3PXP&issuer=Example"
    });
    if(url.endsWith("/profile"))return json({profile:{firstName:"<Test>",lastName:"Case",displayName:"Example"}});
    return json({result:[]});
  };
  const app=staff?createOperator(config,fetcher):createConsole(config,fetcher);
  const path=staff?"/operator/settings":"/account/settings";
  const cookie=sealCookie(config,staff?"__Secure-spitzli-operator-session":"__Host-spitzli-account-session",
    {accessToken:"fixture",...(staff?{csrf:"csrf-staff"}:{})},now()+120,staff?"/operator":"/").split(";")[0]!;
  const html=await (await app(new Request(origin+path,{headers:{cookie}}))).text();
  expect(html).toContain("&lt;Test&gt;");
  expect(html).not.toContain("/ui/console/");
  expect(html).not.toContain("Bearer fixture");
  expect(html).toContain('name="security" value="passkey"');
  const csrf=html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? "";
  const post=(security:string,fields:Record<string,string>,from=origin)=>app(new Request(origin+path,{method:"POST",headers:{cookie,origin:from},body:new URLSearchParams({security,csrf,...fields})}));
  expect((await post("profile",{csrf:"wrong"})).status).toBe(403);
  expect((await post("profile",{},"https://other.example")).status).toBe(403);
  expect((await post("remove-key",{confirm:"yes",id:"../other"})).status).toBe(400);
  expect((await post("password",{oldPassword:"test",newPassword:"a",repeat:"b"})).status).toBe(422);
  expect(calls).toHaveLength(0);
  const enrollment=await post("otp",{});
  expect(enrollment.headers.get("cache-control")).toContain("no-store");
  const setup=await enrollment.text();
  expect(setup).toContain('<svg class="otp-qr"');
  expect(setup).toContain("<details><summary>");
  expect(setup).toContain("<code>JBSWY3DPEHPK3PXP</code>");
  expect(setup).not.toContain("otpauth://");
  expect(setup).toContain('autocomplete="one-time-code"');
  expect((await post("verify-otp",{code:"012345"})).status).toBe(303);
  expect((await post("profile",{firstName:"Test",lastName:"Case",displayName:"Example",userId:"other"})).headers.get("location")).toBe(path+"?saved=1");
  expect(calls).toEqual([origin+"/auth/v1/users/me/profile"]);
});

test("authenticator setup, password changes and passkeys post only to the current user",async()=>{
 const config:ConsoleConfig={issuer:origin,origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),port:3002,bind:"127.0.0.1",scopes,clientId:"operator",basePath:"/operator"};
 const cookie=sealCookie(config,"__Secure-spitzli-operator-session",{csrf:"fixture",accessToken:"staff"},now()+120,"/operator").split(";")[0]!;
 const calls:{path:string; method:string; data:unknown}[]=[];
 const app=createOperator(config,(url,init)=>{
   expect(init?.redirect).toBe("error");
   expect(new Headers(init?.headers).get("authorization")).toBe("Bearer staff");
   const path=new URL(url).pathname;
   expect(path.startsWith("/auth/v1/users/me/")).toBeTrue();
   calls.push({path,method:init?.method??"",data:typeof init?.body==="string" ? JSON.parse(init.body) : null});
   if(path.endsWith("/auth_factors/otp")) return json({secret:"setup-fixture"});
   if(path.endsWith("/passwordless")) return json({key:{publicKey:"e30="}});
   if(path.endsWith("/email"))return json({message:"private-provider-response"},{status:403});
   return json({});
 });
 const post=(security:string,fields:Record<string,string>={})=>app(new Request(origin+"/operator/settings",{
   method:"POST",headers:{cookie,origin},body:new URLSearchParams({csrf:"fixture",security,...fields})
 }));
 const otp=await post("otp");
 expect(otp.headers.get("cache-control")).toContain("no-store");
 expect(await otp.text()).toContain("setup-fixture");
 expect((await post("verify-otp",{code:"123456"})).status).toBe(303);
 expect(calls.at(-1)?.data).toEqual({code:"123456"});
 expect((await post("password",{oldPassword:" old ",newPassword:" new ",repeat:" new "})).status).toBe(303);
 expect(calls.at(-1)?.data).toEqual({oldPassword:" old ",newPassword:" new "});
 const setup=await post("passkey",{name:"Phone"});
 expect(await setup.text()).toContain('src="/operator/account/passkey.js"');
 expect((await post("verify-passkey",{name:"Phone",credential:"fixture"})).status).toBe(303);
 expect(calls.at(-1)?.data).toEqual({verification:{publicKeyCredential:"fixture",tokenName:"Phone"}});
 expect((await post("remove-key",{confirm:"yes",id:"key-1"})).status).toBe(303);
 expect(calls.at(-1)).toEqual({method:"DELETE",path:"/auth/v1/users/me/passwordless/key-1",data:null});
 const failed=await post("email",{email:"user@example.org"});
 expect(failed.status).toBe(422);
 expect(await failed.text()).not.toContain("private-provider-response");
});

test("the personal settings cookie never grants a customer workspace",async()=>{
 const config:ConsoleConfig={issuer:origin,origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),port:3000,bind:"127.0.0.1",scopes:"openid",clientId:"product",accounts:{clientId:"account",scopes}};
 const name="__Host-spitzli-personal-settings";
 const cookie=sealCookie(config,name,{accessToken:"personal"},now()+120).split(";")[0]!;
 const calls:string[]=[];
 const app=createConsole(config,(url)=>{
  calls.push(url);
  return json({profile:{firstName:"Self",lastName:"Only"},result:[]});
 });
 const get=(path:string,cookieHeader=cookie)=>app(new Request(origin+path,{headers:{cookie:cookieHeader}}));
 expect((await get("/account/settings")).status).toBe(200);
 expect((await get("/account")).headers.get("location")).toBe("/account/sign-in");
 expect((await get("/account",cookie.replace(name,"__Host-spitzli-account-session"))).headers.get("location")).toBe("/account/sign-in");
 expect(calls.every(path=>path.startsWith(origin+"/auth/v1/users/me/")||path===origin+"/oidc/v1/userinfo")).toBeTrue();
});

test.each([true,false])("account recovery distinguishes MFA, session denials and outages, staff=%s",async staff=>{
  const config:ConsoleConfig={issuer:origin,origin,coreOrigin:"http://127.0.0.1:8080",key:randomBytes(32),port:3000,bind:"127.0.0.1",scopes,clientId:"operator",...(staff?{basePath:"/operator"}:{accounts:{clientId:"account",scopes}})};
  const path=staff?"/operator/settings":"/account/settings";
  const cookie=sealCookie(config,staff?"__Secure-spitzli-operator-session":"__Host-spitzli-account-session",
    {accessToken:"fixture",...(staff?{csrf:"csrf-staff"}:{})},now()+120,staff?"/operator":"/").split(";")[0]!;
  const signIn=staff?"/operator/login?next=%2Fsettings":"/account/sign-in?next=settings";
  async function render(status:number,id="") {
    const fetcher:Fetch=url=>{
      if(!url.endsWith("/profile"))return json({result:[]});
      if(!status) return Promise.reject(new Error("network"));
      return json({message:"private-provider-details",details:[{id}]},{status});
    };
    const app=staff?createOperator(config,fetcher):createConsole(config,fetcher);
    const response=await app(new Request(origin+path,{headers:{cookie,"accept-language":"en"}}));
    expect(response.status).toBe(200);
    const html=await response.text();
    expect(html).not.toContain("private-provider-details");
    expect(html).not.toContain("AUTHZ-Kl3p0");
    expect(html).not.toContain('name="security"');
    expect(html).toContain('name="theme"');
    return html;
  }
  const mfa=await render(403,"AUTHZ-Kl3p0");
  expect(mfa).toContain("multi-factor authentication");
  expect(mfa).toContain(`href="${signIn}"`);
  const expired=await render(401);
  expect(expired).toContain("Sign in again to manage your account.");
  expect(expired).toContain(`href="${signIn}"`);
  const denied=await render(403);
  expect(denied).toContain("does not have permission");
  expect(denied).not.toContain("multi-factor authentication");
  for(const status of [0,200,429,503]){
    const outage=await render(status);
    expect(outage).toContain("temporarily unavailable");
    expect(outage).toContain(`href="${path}">Retry</a>`);
    expect(outage).not.toContain(`href="${signIn}"`);
  }
});
