import { renderSVG } from "uqr";
import { createHmac } from "node:crypto";
import { gettext as tr } from "../operator/stripe-gettext.js";
import type { ConsoleConfig, Fetch } from "./auth.js";
import { escaping as e, fail, go, page } from "./view.js";
import { t } from "./i18n.js";

type Session = {accessToken:string; csrf?:string};
type Data = Record<string,unknown>;
function record(x:unknown):Data {
  return typeof x==="object" && x!==null && !Array.isArray(x) ? x as Data : {};
}
function text(x:unknown) { return typeof x==="string" ? x : ""; }
function rows(x:Data|undefined) { return Array.isArray(x?.result) ? x.result.map(record) : []; }
function enabled(config:ConsoleConfig, session:Session) {
  return (session.csrf ? config.scopes : config.accounts?.scopes ?? config.scopes).split(/\s+/).includes("urn:zitadel:iam:org:project:id:zitadel:aud");
}
function nonce(config:ConsoleConfig,session:Session) {
  return session.csrf ?? createHmac("sha256",config.key).update("account-settings\0").update(session.accessToken).digest("base64url");
}
function requestUser(config:ConsoleConfig,session:Session,fetcher:Fetch,suffix:string,method="GET",body?:Data) {
  return fetcher(config.issuer+"/auth/v1/users/me"+suffix,{method,redirect:"error",signal:AbortSignal.timeout(6000),
    headers:{authorization:"Bearer "+session.accessToken,"content-type":"application/json","cache-control":"no-store"},
    ...(body ? {body:JSON.stringify(body)} : {})});
}
function client(config:ConsoleConfig,session:Session,fetcher:Fetch) {
  return async (suffix:string,method="GET",body?:Data):Promise<Data|undefined> => {
    try {
      const r=await requestUser(config,session,fetcher,suffix,method,body);
      if(!r.ok) return;
      return r.status===204 ? {} : record(await r.json());
    } catch { return; }
  };
}
async function profileForSettings(config:ConsoleConfig,session:Session,fetcher:Fetch):Promise<Data|string> {
  const staff=session.csrf!==undefined;
  const settings=staff?"/settings":"/account/settings";
  const signIn=staff?"/login?next=%2Fsettings":config.accounts?"/account/sign-in?next=settings":undefined;
  const notice=(message:string,href:string,label:string)=>
    `<p role="alert">${e(message)}</p><a class="sz-button" data-variant="primary" href="${href}">${e(label)}</a>`;
  try {
    const response=await requestUser(config,session,fetcher,"/profile");
    if(response.ok){
      const profile=record(record(await response.json()).profile);
      if(Object.keys(profile).length) return profile;
    } else if(response.status===401 || response.status===403) {
      // Only use the stable error ID. Never render provider details or infer MFA from a generic denial.
      const mfa=/\bAUTHZ-Kl3p0\b/.test(await response.text().catch(()=>""));
      const message=mfa?tr("Your current session needs a second factor. Sign in again and complete multi-factor authentication to manage your account.")
        :response.status===401?tr("Sign in again to manage your account.")
        :tr("This session does not have permission to manage your account.");
      return notice(message,signIn??settings,signIn?tr("Sign in again"):t("retry"));
    }
  } catch { /* A temporary outage must not prompt another sign-in. */ }
  return notice(tr("Account settings are temporarily unavailable. Try again in a moment."),settings,t("retry"));
}
// Keep the enrollment URI inside this no-store response. No remote image or QR service.
function enrollmentCode(uri: string, secret: string) {
  if (uri.length > 1024 || !uri.startsWith("otpauth://totp/")) return "";
  try {
    const url = new URL(uri);
    const keys = url.searchParams.getAll("secret");
    if (keys.length !== 1 || keys[0] !== secret || url.pathname.length < 2) return "";
    const svg = renderSVG(uri, {ecc:"M", border:4, pixelSize:1});
    return svg.replace("<svg ", `<svg class="otp-qr" width="240" height="240" shape-rendering="crispEdges" role="img" aria-label="${e(tr("Authenticator setup QR code"))}" `);
  } catch {
    return "";
  }
}
function start(path:string,csrf:string,action:string) {
  return `<form class="security-form" method="post" action="${e(path)}"><input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="security" value="${action}">`;
}
function field(name:string,label:string,value="",type="text",autocomplete="off",required=true) {
  return `<label>${e(label)}<input type="${type}" name="${name}" autocomplete="${autocomplete}" value="${e(value)}" maxlength="200" ${required?"required":""}></label>`;
}
const end=(label:string)=>`<button type="submit">${e(label)}</button></form>`;
export async function selfService(config:ConsoleConfig,session:Session,fetcher:Fetch,url:URL) {
  if(!enabled(config,session)) return "";
  const api=client(config,session,fetcher);
  const [p,factors,keys,sessions,refresh]=await Promise.all([profileForSettings(config,session,fetcher), ...["/auth_factors","/passwordless","/sessions","/tokens/refresh"].map(path=>api(path+"/_search","POST",{}))]);
  if(typeof p==="string") return p;
  const form=(action:string)=>start(url.pathname,nonce(config,session),action);
  const remove=(action:string,id:string,label:string)=>`${form(action)}<input type="hidden" name="id" value="${e(id)}"><label><input type="checkbox" required name="confirm" value="yes"> ${e(label)}</label>${end(tr("Remove"))}`;
  const missing=`<p class="notice">${tr("Could not load this section.")}</p>`;
  const otp=rows(factors).find(item=>item.otp);
  const verification=()=>form("verify-otp")+field("code",tr("Verification code"),"","text","one-time-code")+end(tr("Verify"));
  return `<div class="security-sections" data-inline>${url.searchParams.get("saved")==="1"?`<p role="status">${tr("Changes saved.")}</p>`:""}
  <div class="account-profile"><h3>${e(t("profile"))}</h3>${form("profile")}
  ${field("firstName",tr("First name"),text(p.firstName),"text","given-name")}
  ${field("lastName",tr("Last name"),text(p.lastName),"text","family-name")}
  ${field("displayName",tr("Display name"),text(p.displayName),"text","name")}${end(t("save"))}</div>
  <details><summary>${tr("Email address")}</summary>${form("email")}${field("email",tr("New email address"),"","email","email")}${end(tr("Send verification code"))}
  ${form("verify-email")}${field("code",tr("Verification code"),"","text","one-time-code")}${end(tr("Verify"))}
  ${form("resend-email")}${end(tr("Resend code"))}</details>
  <details><summary>${tr("Change password")}</summary>${form("password")}
  ${field("oldPassword",tr("Current password"),"","password","current-password")}${field("newPassword",tr("New password"),"","password","new-password")}
  ${field("repeat",tr("Repeat new password"),"","password","new-password")}${end(t("save"))}</details>
  <details><summary>${tr("Authenticator app")}</summary>${!factors?missing:otp?.state==="AUTH_FACTOR_STATE_READY"?remove("remove-otp","",tr("Disable authenticator app")):otp?verification()+remove("remove-otp","",tr("Cancel setup")):form("otp")+end(tr("Set up authenticator app"))}</details>
  <details><summary>${tr("Passkeys")}</summary>${!keys?missing:rows(keys).map(k=>remove("remove-key",text(k.id),text(k.name)||tr("Passkey"))).join("")+
    form("passkey")+field("name",tr("Passkey name"))+end(tr("Add passkey"))}</details>
  <details><summary>${t("browserSessions")}</summary>${sessions?rows(sessions).map(s=>`<p>${e(text(s.loginName)||text(s.displayName)||tr("Browser"))} · ${e(text(record(s.details).changeDate)||text(record(s.details).creationDate))}</p>`).join("")||`<p>${tr("No browser sessions reported.")}</p>`:missing}
  <h3>${tr("Authorized applications")}</h3>${refresh?rows(refresh).map(r=>remove("revoke",text(r.id),text(r.clientId)+" · "+text(r.authTime))).join("")||`<p>${tr("No refresh tokens.")}</p>`:missing}</details></div>`;
}

export async function updateSecurity(config:ConsoleConfig,session:Session,fetcher:Fetch,path:string,form:FormData) {
  if(!enabled(config,session)||form.get("csrf")!==nonce(config,session)) return fail(403,true);
  for(const key of form.keys()) if(form.getAll(key).length!==1) return fail(400,true);
  const api=client(config,session,fetcher);
  const value=(key:string)=>text(form.get(key));
  const action=value("security");
  const code=value("code").trim();
  const id=value("id");
  const begin=(what:string)=>start(path,nonce(config,session),what);
  const error=()=>page(t("accountSecurity"),`<section><p role="alert">${tr("The change could not be confirmed. Check your account before trying again.")}</p><a href="${e(path)}">${t("accountSettings")}</a></section>`,422);
  let result:Data|undefined;
  switch(action) {
    case "profile": {
      const current=record((await api("/profile"))?.profile);
      if(!current.firstName||!current.lastName) return error();
      const {nickName,preferredLanguage,gender}=current;
      result=await api("/profile","PUT",{firstName:value("firstName").trim(),lastName:value("lastName").trim(),displayName:value("displayName").trim(),nickName,preferredLanguage,gender}); break;
    }
    case "password":
      if(!value("oldPassword")||!value("newPassword")||value("newPassword")!==value("repeat")) return error();
      result=await api("/password","PUT",{oldPassword:value("oldPassword"),newPassword:value("newPassword")}); break;
    case "email": result=await api("/email","PUT",{email:value("email").trim()});break;
    case "verify-email": result=await api("/email/_verify","POST",{code});break;
    case "resend-email": result=await api("/email/_resend_verification","POST",{});break;
    case "otp": {
      const enrollment=await api("/auth_factors/otp","POST",{});
      const secret=text(enrollment?.secret);
      if(!secret) return error();
      const qr=enrollmentCode(text(enrollment?.url),secret);
      const manual=`<code>${e(secret)}</code>`;
      return page(tr("Authenticator app"),`<section class="otp-setup">
        ${qr ? `<p>${tr("Scan this QR code with your authenticator app, then enter the six-digit code.")}</p>
          ${qr}<details><summary>${tr("Enter the setup key manually")}</summary>${manual}</details>` :
          `<p>${tr("Enter this setup key in your authenticator app and confirm the six-digit code.")}</p>${manual}`}
        ${begin("verify-otp")}<label>${tr("Verification code")}<input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label>${end(tr("Verify"))}</section>`);
    }
    case "verify-otp": result=await api("/auth_factors/otp/_verify","POST",{code});break;
    case "remove-otp": case "remove-key": case "revoke":
      if(value("confirm")!=="yes" || (action!=="remove-otp"&&!/^[a-zA-Z0-9_-]{1,200}$/.test(id))) return fail(400,true);
      result=await api(action==="remove-otp"?"/auth_factors/otp":action==="remove-key"?"/passwordless/"+id:"/tokens/refresh/"+id,"DELETE");break;
    case "passkey": {
      const key=text(record((await api("/passwordless","POST",{}))?.key).publicKey);
      if(!key) return error();
      return page(tr("Passkeys"),`<section>${begin("verify-passkey")}<input type="hidden" name="name" value="${e(value("name"))}">
        <input type="hidden" name="credential"><button type="button" data-passkey="${e(key)}">${tr("Add passkey")}</button>
        <p hidden role="alert">${tr("Passkey registration failed or was cancelled.")}</p></form><a href="${e(path)}">${t("accountSettings")}</a></section>`,200,{passkey:true});
    }
    case "verify-passkey":
      if(!value("credential")||!value("name")) return fail(400,true);
      result=await api("/passwordless/_verify","POST",{verification:{publicKeyCredential:value("credential"),tokenName:value("name")}});break;
    default:return fail(400,true);
  }
  return result?go(path+"?saved=1"):error();
}

export const passkeyScript=`document.querySelector("[data-passkey]").addEventListener("click",async function(){
  try{
    const options=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(this.dataset.passkey),x=>x.charCodeAt(0))));
    const publicKey=PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey || options);
    const credential=await navigator.credentials.create({publicKey});
    this.form.elements.credential.value=btoa(JSON.stringify(credential.toJSON()));
    this.form.requestSubmit();
  } catch { this.form.querySelector("[role=alert]").hidden=false; }
});`;
