import {operatorCan} from "../console/i18n.js";
import { secretField } from "./secret-field.js";
import { setupHelp } from "./setup-help.js";
import { settingsMatch } from "./live-store.js";
import { compute, liveTypes, optionalFeatures, ProbeFailed } from "./compute-live.js";
import { cfHelpers, cloudflareSettings } from "./cloudflare-settings.js";
import { catalogPath, serverTypes } from "./hetzner-catalog.js";
import { sameSecret, random, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { tokenFile } from "../console/service-token.js";
import { escaping as e, go, page } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";
import { capabilities, InvalidSetting, locations, Outdated, paths, profileLimit, providers, save, snapshot, values,
  type Infrastructure, type Paths, type Values } from "./provider-settings.js";

const labels = {hetzner:"Hetzner Cloud",cloudflare:"Cloudflare","dedicated-vm":"Dedicated VM"};
const route=(key:Infrastructure)=>"/plugins/"+key+"/settings";
const headers={"Cache-Control":"private, no-store, no-transform","X-Content-Type-Options":"nosniff","Vary":"Cookie, Accept-Language"};
type Snapshot=ReturnType<typeof snapshot> & {previousRevision?:number|undefined};
type Context={config:ConsoleConfig;fetcher:Fetch;request:Request;session:{accessToken:string;csrf:string}};

async function status(id:Infrastructure, fetcher:Fetch,live=false) {
  if(id==="dedicated-vm"&&live){
    try {
      const probe=await fetcher("http://127.0.0.1:8181/healthz",{redirect:"error",signal:AbortSignal.timeout(4500)});
      return probe.status===204?tr("Connected"):tr("Status unavailable");
    } catch {return tr("Status unavailable")}
  }
  if(id==="dedicated-vm")return tr("Deployment configuration");
  try {
    const key=await tokenFile("/run/spitzli/"+id+"-operator");
    const port=id==="hetzner"?8791:8793;
    const r=await fetcher("http://127.0.0.1:"+port+"/v1/operator/status",{
      headers:{authorization:"Bearer "+key},redirect:"error",signal:AbortSignal.timeout(4500)});
    if(r.ok){
      const body=values(await r.json());
      if(body.id===id && body.contract==="spitzli.operator-status.v1" && body.status==="available")return tr("Connected");
    }
  } catch { /* Do not render upstream errors or credential paths. */ }
  return tr("Status unavailable");
}

function field(name:string,title:string,value:string,required=true){
  return `<label>${e(title)}<input name="${e(name)}" value="${e(value)}" maxlength="256" ${required?"required":""}></label>`;
}
function select(name:string,title:string,options:string[],value:string) {
  return `<label>${e(title)}<select name="${e(name)}">${options.map(x=>`<option value="${e(x)}"${x===value?" selected":""}>${e(x)}</option>`).join("")}</select></label>`;
}
const datum=(title:string,value:unknown)=>`<div><dt>${e(title)}</dt><dd>${e(String(value))}</dd></div>`;
function typePicker(name:string,current:string,required:boolean,architectures:string[]) {
  const id="server-"+name;
  return `<div class="server-picker" data-server-picker
    data-architectures="${e(architectures.join(","))}"
    data-incompatible="${tr("The VM runner in this installation does not support this architecture.")}"
    data-loading="${tr("Checking Hetzner capacity...")}" data-empty="${tr("No matching server types.")}"
    data-deprecated="${tr("Deprecated")}" data-available="${tr("Available")}"
    data-unknown="${tr("Not listed at this location")}" data-unavailable="${tr("Currently unavailable")}"
    data-failure="${tr("Catalog unavailable. Enter a server type manually.")}">
    <label for="${e(id)}">${tr("Server type")}</label>
    <div class="server-entry">
      <input id="${e(id)}" name="${e(name)}" value="${e(current)}" maxlength="63" ${required?"required":""}
        autocomplete="off" spellcheck="false" aria-describedby="${e(id)}-hint" placeholder="${tr("Search by type or architecture")}">
      <button type="button" class="secondary" hidden tabindex="-1" aria-label="${tr("Show server types")}">⌄</button>
      <div role="listbox" aria-label="${tr("Server type")}" id="${e(id)}-options" hidden></div>
    </div>
    <small id="${e(id)}-hint" aria-live="polite" hidden></small>
  </div>`;
}
function controls(id:Infrastructure, data:Snapshot,architectures:string[]) {
  const v=data.settings;
  if(id==="hetzner"){
    const rows=values(v.profiles);
    const images=[...new Set(Object.values(rows).map(row=>String(values(row).image)))];
    const fields=(key:string,p:Values,required=true)=>`<div class="infra-grid">
      ${typePicker(key+".type",String(p.server_type),required,architectures)}
      ${select(key+".location",tr("Location"),locations,String(p.location))}
      ${select(key+".image",tr("Approved image"),images,String(p.image))}</div>`;
    return `${select("default_profile",tr("Default VM profile"),Object.keys(rows),String(v.default_profile))}
      ${Object.entries(rows).map(([name,row])=>`<fieldset><legend>${e(name)}</legend>${fields("profile."+name,values(row))}</fieldset>`).join("")}
      ${Object.keys(rows).length<profileLimit?`<div data-profile-list data-pending="${tr("Not saved yet")}" data-update="${tr("Update profile")}" data-limit="${profileLimit}" data-duplicate="${tr("Choose a unique profile name.")}">
        <fieldset data-profile-draft>
          <legend>${tr("New profile")}</legend>
          <div data-profile-editor>
          <label>${tr("Profile name")}<input name="newName" autocomplete="off" maxlength="63" data-profile-name
            pattern="[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?" placeholder="web-large" aria-describedby="profile-format"></label>
          ${fields("new",{...values(rows[String(v.default_profile)]),server_type:""},false)}
          </div>
          <p data-profile-summary role="status" hidden></p>
          <div class="actions">
            <button type="button" data-confirm-profile hidden>${tr("Add to profiles")}</button>
            <button type="button" class="secondary" data-edit-profile hidden>${tr("Edit")}</button>
            <button type="button" class="secondary" data-remove-profile hidden>${tr("Remove draft")}</button>
          </div>
        </fieldset>
        <button type="button" class="secondary" data-add-profile hidden><span aria-hidden="true">+</span> ${tr("Add profile")}</button>
        <p id="profile-format" class="notice">${tr("Use lowercase letters, digits and internal hyphens. Save settings to keep new profiles.")}</p>
      </div>`:`<p class="notice">${tr("Profile limit reached.")}</p>`}
      <p class="notice">${tr("Existing offerings can select a profile by name. Changing a profile does not resize running servers.")}</p>`;
  }
  if(id==="cloudflare"){
    const enabled=v.features as string[];
    return `<fieldset><legend>${tr("DNS capabilities")}</legend>
      <label class="identity-check"><input type="checkbox" checked disabled> ${tr("Instance addresses (required)")}</label>
      ${[["proxy",tr("Allow proxied records")],["records",tr("Allow additional DNS records")]].map(([key,title])=>
        `<label class="identity-check"><input type="checkbox" name="${key}" value="yes" ${enabled.includes(key!)?"checked":""}> ${title}</label>`).join("")}
      </fieldset><p class="notice">${tr("The zone and domain are tied to the installation. Changing permissions does not rewrite existing records.")}</p>`;
  }
  return `${field("health_path",tr("HTTPS health check path"),String(v.health_path))}
    <p class="notice">${tr("The runner checks this path after deployment. Bootstrap versions are pinned by the installation.")}</p>`;
}

function summary(id:Infrastructure,d:Snapshot) {
  if(id==="hetzner")return datum(tr("Default VM profile"),d.active.default_profile)+
    datum(tr("Baseline firewall"),d.info.firewallConfigured?tr("Configured"):tr("Not set"))+
    Object.entries(values(d.active.profiles)).map(([key,row])=>{
      const v=values(row);return datum(key,[v.server_type,v.location,v.image].join(" · "));
    }).join("");
  if(id==="cloudflare")return datum(tr("Address domain"),d.info.suffix)+datum(tr("DNS zone"),d.info.zoneConfigured?tr("Configured"):tr("Not set"))+
    datum(tr("DNS capabilities"),(d.active.features as string[]).join(", "));
  const boot=values(d.active.bootstrap);
  return datum(tr("HTTPS health check path"),d.active.health_path)+datum("K3s",boot.k3s_channel)+datum("Helm",boot.helm_version)+datum(tr("Providers"),"Hetzner Cloud · Cloudflare");
}
export function hetznerCapabilities(enabled: readonly string[]) {
  const options: Record<string, [string, string]> = {
    power: [tr("Power controls"), tr("Start, stop or restart a server.")],
    resize: [tr("Resize servers"), tr("Switch a stopped server to another profile at the same location.")],
    protection: [tr("Server protection"), tr("Protect a server against deletion and rebuilding.")],
    backups: [tr("Backups"), tr("Turn automatic backups on or off for a server.")],
    snapshots: [tr("Snapshots"), tr("Create, restore and delete server snapshots.")],
    volumes: [tr("Volumes"), tr("Add, expand or remove storage volumes.")],
    firewall: [tr("Firewalls"), tr("Manage server rules alongside the project firewall.")],
    metrics: [tr("Metrics"), tr("Read CPU, disk and network usage.")],
    catalog: [tr("Server catalog"), tr("Look up resources and monthly prices for VM profiles.")],
  };
  return `<fieldset class="hetzner-capabilities"><legend>${tr("Provider capabilities")}</legend>
    <p class="notice">${tr("Choose what the plugin can do. Saving permissions leaves existing servers and backups unchanged.")}</p>
    <div class="hetzner-permissions">${optionalFeatures.map(key => {
      const [label, description] = options[key]!;
      return `<label><input type="checkbox" name="feature.${key}" value="yes" ${enabled.includes(key) ? "checked" : ""}
        aria-labelledby="feature-${key}" aria-describedby="hint-${key}">
        <span id="feature-${key}">${e(label)}</span><small id="hint-${key}">${e(description)}</small></label>`;
    }).join("")}</div></fieldset>`;
}

function computeControls(id:Infrastructure,data:Snapshot) {
  if(id==="hetzner"){
    return `<fieldset><legend>${tr("Connection")}</legend>
      <p class="notice">${data.info.customToken?tr("Custom API token"):tr("Deployment token")} · ${tr("Leave blank to keep the current token. A replacement is stored only when you save.")}</p>
      ${secretField("token", tr("API token"), "help-hetzner")}
      ${setupHelp("hetzner")}
      ${operatorCan("operator.infrastructure.credentials")&&data.info.customToken?`<label class="identity-check"><input type="checkbox" name="useDeploymentToken" value="yes"> ${tr("Use the deployment token again")}</label>`:""}
      <p class="notice">${tr("The connection test checks server access and the configured project firewall without creating resources.")}</p>
    </fieldset>
    ${hetznerCapabilities(data.settings.features as string[])}`;
  }
  const boot=values(data.settings.bootstrap);
  return `<fieldset><legend>${tr("New VM installations")}</legend><div class="infra-grid">
    ${field("k3s_channel",tr("K3s channel"),String(boot.k3s_channel))}
    ${field("helm_version",tr("Helm release"),String(boot.helm_version))}</div>
    ${field("helm_sha256",tr("Helm archive SHA-256"),String(boot.helm_sha256))}
    <p class="notice">${tr("A changed Helm release must match its published checksum. These versions apply when the tools are first installed.")}</p>
    ${setupHelp("bootstrap")}
  </fieldset>`;
}

function view(id:Infrastructure,d:Snapshot,csrf:string,state:string,saved:boolean,architectures:string[],live=false,tested=false){
  const hidden=`<input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="etag" value="${e(d.etag)}">`;
  const writable=operatorCan("operator.infrastructure.write");
  const restore=writable && (id==="dedicated-vm"||operatorCan("operator.infrastructure.credentials"));
  const msg=d.conflict?tr("The installation changed. Reset the saved override before editing."):d.pending?tr("Saved for the next management rollout"):tr("Active");
  return page(labels[id],`<section class="bill-plan"><div class="bill-line"><h2>${tr("Active configuration")}</h2><span class="bill-state">${state}</span></div>
    <dl class="infra-grid">${summary(id,d)}</dl>
    ${live?"":`<p class="notice">${tr("Credentials are managed by the deployment and are never shown here.")}</p>`}</section>
    <section><div class="bill-line"><h2>${tr("Provider settings")}</h2><span class="bill-state">${msg}</span></div>
    ${saved?`<p role="status">${tr("Changes saved.")}</p>`:""}
    <p class="notice">${live?tr("Changes apply to new requests without restarting the service."):tr("Changes take effect on the next management rollout. Saving does not restart a service.")} · ${tr("Revision")} ${d.revision}</p>
    ${!writable||d.conflict?"":`<form method="post" action="${route(id)}">${hidden}${live?computeControls(id,d):""}
      ${live&&id==="dedicated-vm"?field("health_path",tr("HTTPS health check path"),String(d.settings.health_path)):controls(id,d,architectures)}
      ${tested?`<p role="status">${tr("Connection verified. No changes were saved.")}</p>`:""}
      ${live?`<button class="secondary" type="submit" name="action" data-connection-test data-loading="${tr("Testing connection...")}" data-failure="${tr("Request failed. Check the token and try again.")}" value="test">${tr("Test connection")}</button>`:""}
      <button type="submit" name="action" value="save">${live?tr("Save and apply now"):tr("Save settings")}</button></form>`}
    ${restore&&d.previousRevision!==undefined?`<form method="post" action="${route(id)}">${hidden}<button type="submit" class="secondary" name="action" value="rollback">${tr("Restore revision")} ${d.previousRevision}</button><p class="notice">${tr("Restoring a revision also restores its credential binding.")}</p></form>`:""}
    ${restore&&d.revision?`<form method="post" action="${route(id)}">${hidden}<button class="secondary" type="submit" name="action" value="reset">${tr("Use deployment defaults")}</button></form>`:""}</section>
    <nav><a href="/offerings">${tr("Offerings")}</a><a href="/instances">${tr("Instances")}</a></nav>`,
    200,{...(live?{copy:true}:{}),hetznerPicker:id==="hetzner",parent:{href:"/plugins",label:tr("Back to plugins")},logout:{csrf}});
}
function inputValue(form:FormData,key:string){
  const value=form.get(key);
  if(value!==null && typeof value!=="string")throw new InvalidSetting();
  return value??"";
}
function decode(id:Infrastructure,form:FormData,current:Values):Values {
  const read=(key:string)=>inputValue(form,key).trim();
  if(id==="dedicated-vm")return {bootstrap:current.bootstrap,health_path:read("health_path")};
  if(id==="cloudflare")return {features:capabilities.filter(key=>key==="address"||read(key)==="yes")};
  const profile=(prefix:string)=>({server_type:read(prefix+".type"),image:read(prefix+".image"),location:read(prefix+".location")});
  const entries=Object.keys(values(current.profiles)).map(name=>[name,profile("profile."+name)] as const);
  // The unenhanced form and older open tabs submit the single "new" row.
  const drafts=new Set<string>();
  for(const key of form.keys()){
    const match=/^(new(?:\.[0-9]+)?)\.(?:type|location|image|name)$/.exec(key);
    if(match) drafts.add(match[1]!);
    if(key==="newName") drafts.add("new");
  }
  for(const prefix of drafts) {
    const added=read(prefix==="new"?"newName":prefix+".name");
    if(prefix==="new"&&!added&&!read("new.type"))continue;
    if(!added||entries.some(([name])=>name===added))throw new InvalidSetting();
    entries.push([added,profile(prefix)]);
  }
  return {default_profile:read("default_profile"),profiles:Object.fromEntries(entries)};
}

export async function infrastructure(id:Infrastructure,{config,fetcher,request,session}:Context,p:Paths=paths){
  const url=new URL(request.url);
  const catalog=id==="hetzner" && url.pathname===catalogPath;
  const live=id==="cloudflare" && config.cloudflareLive===true;
  const computeLive=config.computeLive && id!=="cloudflare";
  const api=catalog || url.pathname===route(id)+".json" || (live && cfHelpers.includes(url.pathname));
  const requestId=random();
  const failure=(code:number)=>{
    const message=code===412?tr("Settings changed. Reload before saving."):code===400?tr("Check the provider settings."):
      code===422?tr("Verification failed. Check the credentials, project or release checksum. No settings were changed."):code===403?tr("Access denied"):tr("Provider settings unavailable");
    return api?Response.json({error:message,requestId},{status:code,headers}):
      page(labels[id],`<section><p role="alert">${message}</p><a href="${route(id)}">${tr("Provider settings")}</a></section>`,code,
        {parent:{href:"/plugins",label:tr("Back to plugins")}});
  };
  if(!config.providerSettings||!config.managedServices?.includes(id))return failure(404);
  if(catalog && request.method!=="GET")return failure(405);
  if(!live&&request.method!=="GET"&&!(computeLive&&api&&request.method==="POST")&&request.method!==(api?"PUT":"POST"))return failure(405);
  const write=request.method!=="GET";
  if(write&&request.headers.get("origin")!==config.origin)return failure(403);
  try {
    const check=await fetcher(config.coreOrigin+(config.operatorIam?"/v1/operator/me":"/v1/operator/saas"),{headers:{authorization:"Bearer "+session.accessToken,"x-request-id":requestId},
      redirect:"error",signal:AbortSignal.timeout(5000)});
    if(!check.ok)return failure(check.status===401||check.status===403?403:503);
    if(values(await check.json()).namedStaff!==true)return failure(403);
    if(live)return await cloudflareSettings({config,fetcher,request,session},requestId,()=>status(id,fetcher));
    if(catalog) {
      try {
        return Response.json({items:await (computeLive?liveTypes:serverTypes)(fetcher)},{headers:{...headers,"X-Request-Id":requestId}});
      } catch {return failure(503)}
    }
    const runtime=computeLive ? compute(id,p):undefined;
    let data:Snapshot=runtime?runtime.snapshot():snapshot(id,p);
    let action="save";
    if(write){
      const content=request.headers.get("content-type")?.split(";",1)[0]?.trim();
      if(content!==(api?"application/json":"application/x-www-form-urlencoded"))return failure(400);
      const bytes=await request.arrayBuffer();
      if(bytes.byteLength>32768)return failure(413);
      let reset=false, etag:string, changes:unknown;
      if(api){
        if(!sameSecret(request.headers.get("x-csrf-token")??"",session.csrf))return failure(403);
        etag=settingsMatch(request);
        changes=JSON.parse(new TextDecoder().decode(bytes));
        if(runtime){
          const body=values(changes);
          if(request.method==="POST")action="test";
          else if(Object.keys(body).length===1 && (body.rollback===true || body.reset===true))action=body.rollback===true?"rollback":"reset";
        }
      }else{
        const form=await new Response(bytes,{headers:{"content-type":content}}).formData();
        if([...form.keys()].some(k=>form.getAll(k).length!==1))return failure(400);
        if(!sameSecret(inputValue(form,"csrf"),session.csrf))return failure(403);
        etag=inputValue(form,"etag");
        action=inputValue(form,"action");
        reset=action==="reset";
        if(!(runtime?["test","save","reset","rollback"]:["save","reset"]).includes(action))return failure(400);
        if(!reset&&action!=="rollback"){
          const decoded=decode(id,form,data.settings);
          if(runtime && id==="hetzner"){
            decoded.token=inputValue(form,"token").trim();
            decoded.useDeploymentToken=form.get("useDeploymentToken")==="yes";
            decoded.features=optionalFeatures.filter(k=>form.get("feature."+k)==="yes");
          }else if(runtime){
            decoded.bootstrap=Object.fromEntries(["k3s_channel","helm_version","helm_sha256"].map(k=>[k,inputValue(form,k).trim()]));
          }
          changes=decoded;
        }
      }
      data=runtime?await runtime.update(fetcher,etag,changes,action):save(id,p,etag,changes,reset);
      if(action==="test"){
        if(api)return Response.json({verified:true,revision:data.revision},{headers});
        return view(id,data,session.csrf,await status(id,fetcher,true),false,config.runnerArchitectures??[],true,true);
      }
      console.info(JSON.stringify({event:"provider_settings_saved",provider:id,requestId,revision:data.revision,reset,action}));
      if(!api)return go(route(id)+"?saved=1");
    }
    if(api)return Response.json(data,{headers:{...headers,ETag:data.etag,"X-Request-Id":requestId,"X-CSRF-Token":session.csrf}});
    return view(id,data,session.csrf,await status(id,fetcher,!!runtime),url.searchParams.get("saved")==="1",config.runnerArchitectures??[],!!runtime);
  } catch(error) {
    return failure(error instanceof ProbeFailed?422:error instanceof Outdated?412:error instanceof InvalidSetting||error instanceof SyntaxError?400:503);
  }
}

export const infrastructurePanels=providers.map(id=>({
  kind:"selfValidated" as const,...(id==="hetzner"?{catalogPath}:{}),...(id==="cloudflare"?{helperPaths:cfHelpers}:{}),path:route(id),apiPath:route(id)+".json",
  enabled:(c:ConsoleConfig)=>!!c.providerSettings && !!c.managedServices?.includes(id),
  english:()=>true,navigation:():[string,string]=>[id==="dedicated-vm"?"app":id,labels[id]],
  inventory:()=>({group:"services" as const,icon:({hetzner:"hetzner",cloudflare:"cloudflare","dedicated-vm":"vm"} as const)[id],
    title:labels[id],label:tr("Provider settings"),copy:id==="hetzner"?tr("Compute and server profiles for virtual machines"):
      id==="cloudflare"?tr("DNS records and addresses for customer instances"):tr("Provision and update dedicated customer instances")}),
  handle:(ctx:Context)=>infrastructure(id,ctx),
}));
