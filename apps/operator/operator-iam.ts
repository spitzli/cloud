import { sameSecret, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { locale, t } from "../console/i18n.js";
import { escaping as e, fail, go, page } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";

type Session = {accessToken:string; csrf:string};
type Expiry = number | null | undefined;
type Grant = { role:string; expiresAt?:Expiry };
type Member = Grant & { subject:string; suspended?:boolean; email?:string|null; groups:string[]; permissions:string[]; deny?:string[] };
type Role = { id:string; name:string; builtin:boolean; permissions:string[]; deny?:string[] };
type Group = { id:string; name:string; role:string };
type Invite = Grant & { id:string; email:string; memberExpiresAt?:Expiry };
type Service = {id:string; name:string; permissions:string[]; expiresAt:number};
type Audit = { action:string; at:number; actor:string; target:string };
type Directory = {
  revision:number; canManage:boolean; canRead?:boolean; canAudit?:boolean;
  permissions:string[]; members:Member[]; groups:Group[]; roles:Role[];
  services?:Service[]; invitations:Invite[]; audit:Audit[];
};
type View = { data:Directory; csrf:string; invitationReady:boolean };

const path = "/iam";
const endpoint = "/v1/operator/iam";
const login = "/login?next=%2Fiam";
const roleNames = new Map([
  ["owner",()=>tr("Owner")],["admin",()=>tr("Administrator")],
  ["support",()=>tr("Support")],["finance",()=>tr("Finance")],
  ["infrastructure",()=>tr("Infrastructure")],["auditor",()=>tr("Auditor")],
]);
const abilityNames = new Map([
  ["operator.console.read",()=>tr("Open the operator console")],
  ["operator.config.read",()=>tr("View installation settings")],
  ["operator.config.write",()=>tr("Change installation settings")],
  ["operator.customers.read",()=>tr("View customers")],
  ["operator.customers.write",()=>tr("Manage customers")],
  ["operator.customers.invite",()=>tr("Invite customers")],
  ["operator.identity.read",()=>tr("View sign-in policies")],
  ["operator.identity.write",()=>tr("Change sign-in policies")],
  ["operator.billing.read",()=>tr("View billing")],
  ["operator.billing.write",()=>tr("Manage billing")],
  ["operator.billing.policy",()=>tr("Change the billing policy")],
  ["operator.stripe.read",()=>tr("View Stripe settings")],
  ["operator.stripe.write",()=>tr("Manage Stripe")],
  ["operator.stripe.credentials",()=>tr("Replace Stripe credentials")],
  ["operator.infrastructure.read",()=>tr("View infrastructure")],
  ["operator.infrastructure.write",()=>tr("Manage infrastructure")],
  ["operator.infrastructure.credentials",()=>tr("Replace infrastructure credentials")],
  ["operator.plugins.read",()=>tr("View plugins")],
  ["operator.plugins.write",()=>tr("Manage plugins")],
  ["operator.offerings.read",()=>tr("View offerings")],
  ["operator.offerings.write",()=>tr("Manage offerings")],
  ["operator.instances.read",()=>tr("View instances")],
  ["operator.instances.reveal",()=>tr("Reveal instance secrets")],
  ["operator.instances.write",()=>tr("Manage instances")],
  ["operator.viewer.access",()=>tr("Use the approved database viewer")],
  ["operator.updates.manage",()=>tr("Manage updates")],
  ["operator.iam.read",()=>tr("View operator access")],
  ["operator.iam.manage",()=>tr("Manage operator access")],
  ["operator.audit.read",()=>tr("View activity")],
]);
const eventNames = new Map([
  ["service",()=>tr("Service account created")],
  ["rotateService",()=>tr("Service account token rotated")],
  ["removeService",()=>tr("Service account removed")],
  ["invite",()=>tr("Invitation created")],
  ["resend",()=>tr("Invitation renewed")],
  ["revokeInvite",()=>tr("Invitation revoked")],
  ["accept",()=>tr("Invitation accepted")],
  ["member",()=>tr("Access changed")],
  ["suspend",()=>tr("Access suspended")],
  ["reactivate",()=>tr("Access restored")],
  ["remove",()=>tr("Access removed")],
  ["role",()=>tr("Role saved")],
  ["group",()=>tr("Group saved")],
  ["removeGroup",()=>tr("Group removed")],
  ["removeRole",()=>tr("Role removed")],
]);
const date = (value:Expiry) => value ? new Intl.DateTimeFormat(locale(), {
  timeZone:"UTC",dateStyle:"medium",timeStyle:"short",
}).format(value*1000)+" UTC" : tr("No expiry");
const roleName = (data:Directory,id:string) => {
  const role=data.roles.find(r=>r.id===id);
  return e((role?.builtin && roleNames.get(id)?.()) || role?.name || id);
};
const hidden = (name:string,value:string|number) => `<input type="hidden" name="${name}" value="${e(value)}">`;
const begin = ({data,csrf}:View, action:string) => `<form method="post" action="${path}" autocomplete="off">
  ${hidden("csrf",csrf)}${hidden("revision",data.revision)}${hidden("action",action)}`;
const save = (label:string) => `<button type="submit">${label}</button></form>`;
const count = (n:number) => `<span class="oi-count">${n}</span>`;
const tabs = (data:Directory) => [
  ...(data.canRead!==false ? [["team",tr("Team & invitations")],["groups",tr("Groups")],["roles",tr("Roles & permissions")]] : []),
  ...(data.canManage===true ? [["services",tr("Service accounts")]] : []),
  ...(data.canAudit!==false ? [["activity",tr("Activity")]] : []),
];
const link = (tab:string) => tab==="team"?path:path+"?tab="+tab;
const frame = (html:string,status=200) => page(tr("Operator access"),
  `<div class="oi" data-inline>${html}</div>`,status,{copy:true});

function grants(items:string[], deny:string[] = []) {
  const list=(ids:string[])=>`<ul class="oi-grants">${ids.map(id=>`<li title="${e(id)}">${e(abilityNames.get(id)?.()??id)}</li>`).join("")}</ul>`;
  return `${items.length?list(items):`<p class="notice">${tr("No permissions")}</p>`}
    ${deny.length?`<h3>${tr("Denied permissions")}</h3>${list(deny)}`:""}`;
}

function chooseRole(data:Directory, selected?:string, group=false) {
  return `<label>${tr("Role")}<select name="role" required>
    <option value="">${tr("Choose a role")}</option>
    ${data.roles.filter(r=>!group || r.id!=="owner").map(r=>
      `<option value="${e(r.id)}"${r.id===selected?" selected":""}>${roleName(data,r.id)}</option>`).join("")}</select></label>`;
}
function expiry(until:Expiry) {
  const value=until?new Date(until*1000).toISOString().slice(0,19):"";
  return `<label>${tr("Access ends (UTC, optional)")}<input type="datetime-local" name="expiresAt" step="1" value="${value}"></label>`;
}
function remove(view:View, action:string, id:string, label:string, hint:string) {
  return `<details class="oi-danger"><summary>${label}</summary><p>${hint}</p>
    ${begin(view,action)}${hidden(["remove","suspend"].includes(action)?"subject":"id",id)}${save(label)}</details>`;
}

// Keep the full role and group catalog for selectors, but only build editors
// for the visible rows. Never carry arbitrary query values into navigation.
function windowed<T>(values:T[],url:URL,section:"invitations"|"members"|"groups"|"roles"|"services"|"activity"){
  const size=20;
  const pages=Math.ceil(values.length/size);
  const number=Number(url.searchParams.get(section));
  const index=Number.isSafeInteger(number)&&number>0&&number<=pages?number:1;
  const tab=section==="invitations"||section==="members"?"team":section;
  const target=(n:number)=>`${path}?tab=${tab}&amp;${section}=${n}#oi-${section}`;
  return {
    items:values.slice((index-1)*size,index*size),
    nav:pages<2?"":`<nav class="oi-pages">
      ${index>1?`<a href="${target(index-1)}">← ${tr("Previous page")}</a>`:""}
      <small>${index} / ${pages}</small>
      ${index<pages?`<a href="${target(index+1)}">${tr("Next page")} →</a>`:""}
    </nav>`,
  };
}

function invitations(view:View,url:URL) {
  const {data}=view;
  const {items,nav}=windowed(data.invitations,url,"invitations");
  const invite=!data.canManage?"":!view.invitationReady?
    `<p class="notice">${tr("Sign in again with MFA before preparing an invitation.")}</p>
     <a class="sz-button" data-variant="primary" href="${login}">${tr("Sign in again")}</a>`
    :`<details class="oi-create">
      <summary>${tr("Invite operator")}</summary>
      ${begin(view,"preview")}<div class="oi-fields">
      <label>${tr("Email address")}<input name="email" type="email" maxlength="200" required></label>
      ${chooseRole(data)}${expiry(null)}</div>
      <p class="notice">${tr("The invitation is valid for up to seven days. The optional end date limits access after acceptance.")}</p>
      ${save(tr("Review access"))}</details>`;
  return `<section id="oi-invitations" class="oi-invitations"><div class="oi-heading"><h2>${tr("Invitations")} ${count(data.invitations.length)}</h2></div>
    ${invite}
    ${items.map(inv=>`<div class="oi-entry">
      <div class="oi-line"><strong>${e(inv.email)}</strong><span>${roleName(data,inv.role)}</span>
      <small>${tr("Code expires")} · ${e(date(inv.expiresAt))}</small></div>
      ${inv.memberExpiresAt?`<small>${tr("Access ends")} · ${e(date(inv.memberExpiresAt))}</small>`:""}
      ${data.canManage?`<div class="oi-links"><details><summary>${tr("Replace invitation code")}</summary>
          <p>${tr("The previous code will stop working.")}</p>
          ${begin(view,"resend")}${hidden("id",inv.id)}${save(tr("Create new code"))}</details>
        ${remove(view,"revokeInvite",inv.id,tr("Revoke invitation"),tr("The invitation code will stop working."))}</div>`:""}
    </div>`).join("")||`<p class="notice">${tr("No pending invitations.")}</p>`}${nav}</section>`;
}
function team(view:View,url:URL) {
  const {data}=view;
  const {items,nav}=windowed(data.members,url,"members");
  return `${data.canManage?invitations(view,url):""}<section id="oi-members"><div class="oi-heading"><h2>${tr("Operators")} ${count(data.members.length)}</h2></div>
    <p class="notice">${tr("Manage access to this installation. Customer project roles are managed separately.")}</p>
    ${items.map(member=>{
      const groups=member.groups.map(id=>e(data.groups.find(g=>g.id===id)?.name??id));
      return `<details class="oi-entry">
        <summary><span class="oi-line"><strong>${e(member.email||member.subject)}</strong>
          <span>${roleName(data,member.role)}</span><small>${member.suspended?tr("Suspended"):member.expiresAt&&member.expiresAt<=Date.now()/1000?tr("Expired"):e(date(member.expiresAt))}</small></span></summary>
        <div class="oi-body">
        ${member.email?`<small>${tr("User ID")} · ${e(member.subject)}</small>`:""}
        ${groups.length?`<p>${tr("Groups")} · ${groups.join(", ")}</p>`:""}
        <h3>${tr("Effective permissions")}</h3>${grants(member.permissions,member.deny)}
        ${data.canManage?`<details><summary>${tr("Edit access")}</summary>
          ${begin(view,"member")}${hidden("subject",member.subject)}
          <div class="oi-fields">${chooseRole(data,member.role)}${expiry(member.expiresAt)}</div>
          ${data.groups.length?`<fieldset><legend>${tr("Groups")}</legend>
            ${data.groups.map(g=>`<label><input type="checkbox" name="groups" value="${e(g.id)}"${member.groups.includes(g.id)?" checked":""}>${e(g.name)} · ${roleName(data,g.role)}</label>`).join("")}</fieldset>`:""}
          ${save(tr("Save access"))}</details>
          ${member.suspended?`${begin(view,"reactivate")}${hidden("subject",member.subject)}${save(tr("Restore access"))}`:
          remove(view,"suspend",member.subject,tr("Suspend access"),tr("Access will stop until you restore it. The assigned role and groups will be kept."))}
          ${remove(view,"remove",member.subject,tr("Remove operator"),tr("This person will lose operator access. Their sign-in account will remain."))}`:""}
        </div></details>`;
    }).join("")}${nav}</section>`;
}
function namedFields(entry?:Group|Role) {
  return `${entry?hidden("existing",entry.id):""}<label>${tr("Name")}<input name="name" maxlength="80" required value="${e(entry?.name??"")}"></label>
    <label>${tr("ID")}<input name="id" maxlength="64" required pattern="[a-z0-9](?:[a-z0-9_.\\-]{0,62}[a-z0-9])?"
     value="${e(entry?.id??"")}"${entry?" readonly":""}></label>`;
}
const idHint=()=>`<p class="notice">${tr("Use lowercase letters, digits and internal hyphens, periods or underscores for the permanent ID.")}</p>`;
function groups(view:View,url:URL) {
  const {data}=view;
  const {items,nav}=windowed(data.groups,url,"groups");
  const editor=(entry?:Group)=>`${begin(view,"group")}<div class="oi-fields">${namedFields(entry)}
    ${chooseRole(data,entry?.role,true)}</div>${entry?"":idHint()}${save(tr("Save group"))}`;
  return `<section id="oi-groups"><h2>${tr("Groups")} ${count(data.groups.length)}</h2>
    <p class="notice">${tr("Members inherit the group role. Assign people from the team tab.")}</p>
    ${data.canManage?`<details class="oi-create"><summary>${tr("Create group")}</summary>${editor()}</details>`:""}
    ${items.map(g=>{
      const members=data.members.filter(m=>m.groups.includes(g.id));
      return `<details class="oi-entry"><summary><span class="oi-line"><strong>${e(g.name)}</strong><span>${roleName(data,g.role)}</span>
        <small>${tr("Members")} · ${members.length}</small></span></summary>
        <div class="oi-body">${members.length?`<ul>${members.map(m=>`<li>${e(m.email||m.subject)}</li>`).join("")}</ul>`:""}
        ${data.canManage?editor(g)+remove(view,"removeGroup",g.id,tr("Remove group"),
          tr("All members will lose the permissions inherited from this group.")):""}</div></details>`;
    }).join("")||`<p class="notice">${tr("No groups yet.")}</p>`}${nav}</section>`;
}
function roleEditor(view:View,role?:Role) {
  const choices=view.data.permissions.filter(id=>!["operator.console.read","operator.iam.manage","operator.instances.reveal","operator.identity.write"].includes(id));
  return `${begin(view,"role")}<div class="oi-fields">${namedFields(role)}</div>${role?"":idHint()}
    ${role?`<p class="notice">${tr("Saving affects everyone with this role and revokes pending invitations for it.")}</p>`:""}
    <p class="notice">${tr("Console access is included. A denial overrides grants from all groups.")}</p>
    <div class="oi-choices">${choices.map(id=>`<label>${e(abilityNames.get(id)?.()??id)}
      <select name="permission.${e(id)}">
        <option value="">${tr("Not assigned")}</option>
        <option value="allow"${role?.permissions.includes(id)?" selected":""}>${tr("Allow")}</option>
        ${id==="operator.iam.read"?"":`<option value="deny"${role?.deny?.includes(id)?" selected":""}>${tr("Deny")}</option>`}
      </select></label>`).join("")}</div>
    ${save(tr("Save role"))}`;
}
function roles(view:View,url:URL) {
  const {data}=view;
  const {items,nav}=windowed(data.roles,url,"roles");
  return `<section id="oi-roles"><h2>${tr("Roles & permissions")} ${count(data.roles.length)}</h2>
    ${data.canManage?`<details class="oi-create"><summary>${tr("Create role")}</summary>${roleEditor(view)}</details>`:""}
    ${items.map(r=>`<details class="oi-entry"><summary><span class="oi-line">
      <strong>${roleName(data,r.id)}</strong><span>${r.builtin?tr("Built-in"):tr("Custom")}</span>
      <small>${tr("Permissions")} · ${r.permissions.length}</small></span></summary>
      <div class="oi-body">${grants(r.permissions,r.deny)}
      ${data.canManage&&!r.builtin?`<details><summary>${tr("Edit role")}</summary>${roleEditor(view,r)}</details>
        ${remove(view,"removeRole",r.id,tr("Remove role"),tr("Only unused roles can be removed."))}`:""}</div></details>`).join("")}
    ${nav}</section>`;
}
const serviceReads = [
  ["operator.offerings.read","offerings",()=>tr("Offerings")],
  ["operator.instances.read","instances",()=>tr("Instances")],
  ["operator.billing.read","billing",()=>tr("Billing summary only")],
] as const;
const serviceTtl=90*86400;
function serviceExpiry(){
  const utc=(seconds:number)=>new Date(Date.now()+seconds*1000).toISOString().slice(0,16);
  return `<label>${tr("Token expires (UTC, up to 90 days)")}
    <input type="datetime-local" name="expiresAt" required min="${utc(60)}" max="${utc(serviceTtl)}" value="${utc(30*86400)}"></label>`;
}
function services(view:View,url:URL){
  const accounts=view.data.services??[];
  const {items,nav}=windowed(accounts,url,"services");
  return `<section id="oi-services"><h2>${tr("Service accounts")} ${count(accounts.length)}</h2>
    <p class="notice">${tr("Use these read-only tokens for the automation API. Configure provider credentials in the corresponding plugin.")}</p>
    <details class="oi-create"><summary>${tr("Create service account")}</summary>
      ${begin(view,"service")}<div class="oi-fields">${namedFields()}${serviceExpiry()}</div>${idHint()}
      <fieldset><legend>${tr("Choose at least one endpoint")}</legend>
        ${serviceReads.map(([permission,area,label])=>`<label><input type="checkbox" name="permissions" value="${permission}">${label()}
          <code>GET /v1/operator/automation/${area}</code></label>`).join("")}</fieldset>
      ${save(tr("Create token"))}
    </details>
    ${items.map(s=>`<details class="oi-entry">
      <summary><span class="oi-line"><strong>${e(s.name)}</strong><span>${e(s.id)}</span>
      <small>${s.expiresAt<=Date.now()/1000?tr("Expired"):tr("Access ends")} · ${e(date(s.expiresAt))}</small></span></summary>
      <div class="oi-body">
        ${serviceReads.filter(([id])=>s.permissions.includes(id)).map(([,area,label])=>
          `<p>${label()} · <code>GET /v1/operator/automation/${area}</code></p>`).join("")}
        <details><summary>${tr("Rotate token")}</summary>
          <p>${tr("The current token will stop working immediately. The new token keeps the same permissions.")}</p>
          ${begin(view,"rotateService")}${hidden("id",s.id)}${serviceExpiry()}${save(tr("Rotate token"))}
        </details>
        ${remove(view,"removeService",s.id,tr("Remove service account"),tr("Removing this service account immediately revokes its token."))}
      </div></details>`).join("")||`<p class="notice">${tr("No service accounts yet.")}</p>`}${nav}
    </section>`;
}
function serviceReceipt(token:string){
  return frame(`<section><h2>${tr("Service account token")}</h2>
    <p>${tr("Copy this token now and store it securely. It is shown only once. Use it as a bearer token in the Authorization header.")}</p>
    <div class="actions"><label>${tr("API token")}<input readonly autocomplete="off" spellcheck="false" id="oi-service" value="${e(token)}"></label>
      <button type="button" class="secondary" data-copy="oi-service">${t("copy")}</button></div>
    <a href="${link("services")}">${tr("Service accounts")}</a></section>`);
}
function activity(data:Directory,url:URL) {
  const {items,nav}=windowed(data.audit,url,"activity");
  return `<section id="oi-activity"><h2>${tr("Activity")}</h2>
    ${items.map(row=>`<div class="oi-entry oi-line">
      <strong>${e(eventNames.get(row.action)?.()??row.action)}</strong>
      <span>${e(row.actor)} → ${e(row.target)}</span><small>${e(date(row.at))}</small>
    </div>`).join("")||`<p class="notice">${tr("No changes recorded.")}</p>`}${nav}</section>`;
}
function directory(view:View,url:URL) {
  const {data}=view;
  const links=tabs(data);
  const tab=url.searchParams.get("tab")??links[0]?.[0];
  if(!tab||!links.some(([id])=>id===tab))return fail(403);
  const body=tab==="services"?services(view,url):tab==="roles"?roles(view,url):tab==="groups"?groups(view,url):tab==="activity"?activity(data,url):team(view,url);
  return frame(`<nav aria-label="IAM" class="oi-nav">
    ${links.map(([id,label])=>`<a href="${link(id!)}"${tab===id?' aria-current="page"':""}>${label}</a>`).join("")}
    ${data.canManage?`<a href="/identity">${tr("Sign-in policies")}</a>`:""}
    </nav>${url.searchParams.get("saved")==="1"?`<p role="status">${tr("Changes saved.")}</p>`:""}${body}`);
}
function problem(status:number) {
  if(status===401) return go(login);
  const message=status===409 || status===412?tr("Access changed or the entry is in use. Review the current team before trying again."):
    status===403?tr("You do not have permission for this change or your MFA sign-in is no longer recent."):
    status===400||status===422?tr("Check the ID, role and expiry. Owners need permanent access and at least one must remain."):
    tr("Operator access is temporarily unavailable. Review the team before retrying.");
  return frame(`<section><p role="alert">${message}</p><div class="actions">
    ${status===403?`<a class="sz-button" data-variant="primary" href="${login}">${tr("Sign in again")}</a>`:""}
    <a href="${path}">${tr("Back to team")}</a></div></section>`,status);
}
function receipt(config:ConsoleConfig,token:string) {
  const url=config.origin+(config.basePath||"")+path+"/join";
  return frame(`<section><h2>${tr("Share the invitation")}</h2>
    <p>${tr("Send the address and code privately to the invited operator. No email was sent. The code is shown only once.")}</p>
    <div class="actions"><label>${tr("Sign-in address")}<input readonly id="oi-address" value="${e(url)}"></label>
      <button type="button" class="secondary" data-copy="oi-address">${t("copy")}</button></div>
    <div class="actions"><label>${tr("Invitation code")}<input readonly autocomplete="off" spellcheck="false" id="oi-code" value="${e(token)}"></label>
      <button type="button" class="secondary" data-copy="oi-code">${t("copy")}</button></div>
    <a href="${path}">${tr("Back to team")}</a></section>`);
}
function validatePost(config:ConsoleConfig,request:Request,session:Session,form:FormData) {
  if(request.method!=="POST"||request.headers.get("origin")!==config.origin)return false;
  const csrf=form.get("csrf");
  return typeof csrf==="string"&&sameSecret(csrf,session.csrf)
    && [...form].every(([key,value])=>typeof value==="string"&&(key==="groups"||key==="permissions"||form.getAll(key).length===1));
}
function command(form:FormData,data:Directory) {
  const read=(key:string)=>{const value=form.get(key);return typeof value==="string"?value.trim():""};
  const action=read("action"), id=read("id"), name=read("name"),role=read("role"),subject=read("subject");
  if(action==="service"||action==="rotateService"||action==="removeService"){
    if(action==="removeService")return {action,id};
    const raw=read("expiresAt");
    if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(raw))return;
    const expiresAt=Date.parse(raw+"Z")/1000,now=Math.floor(Date.now()/1000);
    if(!Number.isSafeInteger(expiresAt)||expiresAt<=now||expiresAt>now+serviceTtl)return;
    if(action==="rotateService")return {action,id,expiresAt};
    const permissions=form.getAll("permissions");
    if(!permissions.length||permissions.length!==new Set(permissions).size||
      permissions.some(p=>!serviceReads.some(([key])=>key===p)))return;
    return {action,id,name,permissions,expiresAt};
  }
  if(action==="invite"||action==="preview"||action==="member"){
    const raw=read("expiresAt");
    const expiresAt=raw?Date.parse(raw+"Z")/1000:undefined;
    if(raw&&(!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(raw)||!Number.isSafeInteger(expiresAt)||(expiresAt??0)<=Date.now()/1000))return;
    if(!data.roles.some(r=>r.id===role)||(role==="owner"&&expiresAt))return;
    if(action==="member")return {action,subject,role,expiresAt,groups:form.getAll("groups")};
    const email=read("email");
    if(!email||email.length>200)return;
    return {action,email,role,expiresAt};
  }
  if(action==="role"||action==="group"){
    const existing=(action==="role"?data.roles:data.groups).find(entry=>entry.id===id);
    if((existing && read("existing")!==id)||(!existing && form.has("existing")))return;
  }
  if(action==="role"){
    const choices=data.permissions.filter(key=>!["operator.console.read","operator.iam.manage","operator.instances.reveal","operator.identity.write"].includes(key));
    if(!choices.every(key=>form.has("permission."+key)&&["","allow","deny"].includes(read("permission."+key))))return;
    return {action,id,name,permissions:choices.filter(key=>read("permission."+key)==="allow"),
      deny:choices.filter(key=>read("permission."+key)==="deny")};
  }
  if(action==="group")return {action,id,name,role};
  if(action==="remove"||action==="suspend"||action==="reactivate")return {action,subject};
  if(["revokeInvite","resend","removeGroup","removeRole"].includes(action))return {action,id};
}

export async function operatorIam(config:ConsoleConfig,fetcher:Fetch,request:Request,session:Session,stepUp?:string,form?:FormData):Promise<Response>{
  if(form?!validatePost(config,request,session,form):request.method!=="GET")return fail(403);
  const headers={authorization:"Bearer "+session.accessToken};
  const url=config.coreOrigin+endpoint;
  try {
    const current=await fetcher(url,{headers,redirect:"error",signal:AbortSignal.timeout(6000)});
    if(!current.ok)return problem(current.status);
    const data=await current.json() as Directory;
    if(!Number.isSafeInteger(data.revision)||data.revision<0)return problem(503);
    const view={data,csrf:session.csrf,invitationReady:!!stepUp};
    if(!form)return directory(view,new URL(request.url));
    if(data.canManage!==true)return fail(403);
    if(form.get("revision")!==String(data.revision))return problem(409);
    const task=command(form,data);
    if(!task&&form.get("action")==="service")return frame(`<section><p role="alert">${tr("Choose an endpoint and an expiry within 90 days.")}</p>
      <a href="${link("services")}">${tr("Service accounts")}</a></section>`,400);
    if(!task)return problem(400);
    if(task.action==="preview"){
      if(!task.email||!task.role)return problem(400);
      const role=data.roles.find(item=>item.id===task.role)!;
      const permissions=role.permissions.filter(id=>!role.deny?.includes(id)&&!(task.expiresAt&&id==="operator.viewer.access"));
      return frame(`<section><h2>${tr("Review invitation")}</h2>
        <div class="oi-line"><strong>${e(task.email)}</strong><span>${roleName(data,task.role)}</span><small>${e(date(task.expiresAt))}</small></div>
        <h3>${tr("Effective permissions")}</h3>${grants(permissions,role.deny)}
        <p class="notice">${tr("Create a single-use invitation code. You need a recent MFA sign-in to continue.")}</p>
        ${begin(view,"invite")}${hidden("email",task.email)}${hidden("role",task.role)}
        ${hidden("expiresAt",task.expiresAt?new Date(task.expiresAt*1000).toISOString().slice(0,19):"")}
        <div class="actions"><button type="submit">${tr("Create invitation")}</button>
          <a href="${path}">${tr("Cancel")}</a></div></form></section>`);
    }
    if(!stepUp)return problem(403);
    const response=await fetcher(url,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),body:JSON.stringify(task),
      headers:{...headers,"content-type":"application/json","if-match":`"${data.revision}"`,"x-spitzli-step-up":stepUp},
    });
    if(!response.ok)return problem(response.status);
    if(task.action==="service"||task.action==="rotateService"){
      const value=await response.json() as {token?:unknown};
      if(typeof value.token!=="string"||!/^opsa_[0-9a-f]{64}$/.test(value.token))return problem(503);
      return serviceReceipt(value.token);
    }
    if(task.action==="invite"||task.action==="resend"){
      const value=await response.json() as {token?:unknown};
      if(typeof value.token!=="string"||!value.token)return problem(503);
      return receipt(config,value.token);
    }
    await response.body?.cancel();
    const tab=task.action==="removeService"?"services":["group","removeGroup"].includes(task.action)?"groups":["role","removeRole"].includes(task.action)?"roles":"team";
    return go(path+"?tab="+tab+"&saved=1");
  } catch {return problem(503)}
}

export async function operatorJoin(config:ConsoleConfig,fetcher:Fetch,request:Request,session:Session,_stepUp?:string,form?:FormData):Promise<Response>{
  let status=200;
  if(form){
    if(!validatePost(config,request,session,form))return fail(403);
    const token=form.get("token");
    if(typeof token!=="string"||!token.trim()||token.length>512)return fail(400);
    try {
      const result=await fetcher(config.coreOrigin+endpoint+"/accept",{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
        headers:{authorization:"Bearer "+session.accessToken,"content-type":"application/json"},
        body:JSON.stringify({token:token.trim()}),
      });
      await result.body?.cancel();
      if(result.ok)return go("/settings");
      status=result.status;
    } catch {status=503}
  }else if(request.method!=="GET")return fail(405);
  return frame(`<section><h2>${tr("Accept operator invitation")}</h2>
    ${status===200?"":`<p role="alert">${tr("Could not confirm your invitation. Check your account and ask the sender for a current code.")}</p>
      <a href="/login?next=%2Fiam%2Fjoin">${tr("Sign in again")}</a>`}
    <p>${tr("Use the account with the verified email address on the invitation.")}</p>
    <form method="post" action="/iam/join" autocomplete="off">${hidden("csrf",session.csrf)}
    <label>${tr("Invitation code")}<input type="password" autocomplete="one-time-code" name="token" required maxlength="512"></label>
    ${save(tr("Accept invitation"))}</section>`,status);
}

export function personalAccess(permissions:string[], csrf:string){
  return page(tr("My access"),`<div class="oi"><section>
    <h2>${tr("Effective permissions")}</h2>
    <p class="notice">${tr("These permissions apply to this operator console. Access to customer projects is managed separately.")}</p>
    ${grants(permissions)}
    </section><div class="actions"><a href="/settings">${t("accountSettings")}</a></div></div>`,200,{logout:{csrf}});
}
