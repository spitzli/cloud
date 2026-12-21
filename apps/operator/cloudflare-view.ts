import {operatorCan} from "../console/i18n.js";
import { secretField } from "./secret-field.js";
import { setupHelp } from "./setup-help.js";
import { escaping as e, page } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";

type CloudflareData = {
  revision: number;
  etag: string;
  zone: string;
  suffix: string;
  features: string[];
  customToken: boolean;
  zoneName?: string;
  previousRevision?:number;
};

export function cloudflarePage(data: CloudflareData, csrf: string, status: string, saved: boolean) {
  const credential = data.customToken ? tr("Custom API token") : tr("Deployment token");
  const flags = [
    ["address", tr("Instance addresses (required)")],
    ["proxy", tr("Allow proxied records")],
    ["records", tr("Allow additional DNS records")],
    ["tunnel", tr("Allow Cloudflare Tunnels")],
  ] as const;
  const capability = (key: string) => key === "address" || data.features.includes(key);
  const zone = data.zoneName || data.zone;
  return page("Cloudflare", `
    <section class="bill-plan">
      <div class="bill-line"><h2>${tr("Active configuration")}</h2><span class="bill-state">${e(status)}</span></div>
      <dl class="infra-grid">
        <div><dt>${tr("Address domain")}</dt><dd>${e(data.suffix)}</dd></div>
        <div><dt>${tr("DNS zone")}</dt><dd data-current-zone>${e(zone)}</dd></div>
        <div><dt>${tr("API token")}</dt><dd>${credential}</dd></div>
        <div><dt>${tr("DNS capabilities")}</dt><dd>${flags.filter(([key]) => capability(key)).map(([key]) => key).join(", ")}</dd></div>
      </dl>
      ${saved ? `<p role="status">${tr("Cloudflare settings applied.")}</p>` : ""}
    </section>
    ${operatorCan("operator.infrastructure.write")?`<form method="post" id="cloudflare-settings" action="/plugins/cloudflare/settings" autocomplete="off"
      data-loading="${e(tr("Loading zones..."))}" data-empty="${e(tr("No zones found. Enter the zone ID manually."))}"
      data-loaded="${e(tr("Zones loaded"))}" data-test="${e(tr("Testing connection..."))}"
      data-ok="${e(tr("Zone and DNS read access verified."))}" data-error="${e(tr("Request failed. Check the token and try again."))}"
      data-manual="${e(tr("Enter a zone ID manually"))}" data-token-hint="${e(tr("Load zones to use the selected token."))}">
      <input type="hidden" name="csrf" value="${e(csrf)}">
      <input type="hidden" name="etag" value="${e(data.etag)}">
      <section>
        <div class="bill-line"><h2>${tr("Connection")}</h2><small>${tr("Revision")} ${e(data.revision)}</small></div>
        <p class="notice" id="cf-token-hint">${tr("Leave blank to keep the current token. A replacement is stored only when you save.")}</p>
        ${secretField("token", tr("API token"), "cf-token-hint help-cloudflare")}
      ${setupHelp("cloudflare")}
        ${operatorCan("operator.infrastructure.credentials") && data.customToken ? `<label class="identity-check"><input type="checkbox" name="useDeploymentToken" value="yes"> ${tr("Use the deployment token again")}</label>` : ""}
        <div data-zone-tools hidden>
          <div class="actions">
            <label>${tr("Available zones")}<select id="cf-zones" disabled><option value="">${tr("Enter a zone ID manually")}</option></select></label>
            <button type="button" class="secondary" id="cf-load">${tr("Load zones")}</button>
          </div>
          <p role="status" id="cf-zone-status" class="notice" aria-live="polite"></p>
        </div>
        <div class="infra-grid">
          <label>${tr("Zone ID")}<input name="zone" aria-describedby="help-zone" value="${e(data.zone)}" required maxlength="32" pattern="[0-9a-fA-F]{32}" autocapitalize="off" spellcheck="false"></label>
          <label>${tr("Address domain")}<input name="suffix" value="${e(data.suffix)}" list="cf-domains" required maxlength="180" autocapitalize="off" spellcheck="false" aria-describedby="cf-domain-hint"></label>
        </div>
      ${setupHelp("zone")}
        <datalist id="cf-domains"></datalist>
        <p class="notice" id="cf-domain-hint">${tr("Use the zone domain or a subdomain such as apps.example.com. Omit the protocol and path.")}</p>
        <p class="notice">${tr("Before changing the address domain, update active offerings and migrate existing instances.")}
          <a href="/offerings">${tr("Offerings")}</a></p>
        <button type="button" class="secondary" id="cf-test" hidden>${tr("Test connection")}</button>
        <p role="status" class="notice" id="cf-test-status" aria-live="polite"></p>
      </section>
      <section>
        <h2>${tr("DNS capabilities")}</h2>
        ${flags.map(([key, title]) => `<label class="identity-check"><input type="checkbox" value="yes"
          ${key === "address" ? "disabled" : `name="${key}"`} ${capability(key) ? "checked" : ""}> ${title}</label>`).join("")}
        <p class="notice">${tr("Choose only the capabilities allowed by your token. A connection test does not write DNS records.")}</p>
        <button type="submit" name="action" value="save">${tr("Save and apply now")}</button>
      </section>
    </form>`:""}
    ${operatorCan("operator.infrastructure.credentials")&&operatorCan("operator.infrastructure.write")&&data.previousRevision!==undefined?`<section><form method="post" action="/plugins/cloudflare/settings">
      <input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="etag" value="${e(data.etag)}">
      <button class="secondary" type="submit" name="action" value="rollback">${tr("Restore revision")} ${data.previousRevision}</button>
      <p class="notice">${tr("Restoring a revision also restores its credential binding.")}</p></form></section>`:""}
    <nav><a href="/offerings">${tr("Offerings")}</a><a href="/instances">${tr("Instances")}</a></nav>`,
  200, {cloudflareSettings:true, parent:{href:"/plugins", label:tr("Back to plugins")}, logout:{csrf}});
}

// Serialized for the same-origin script route. All mutations use the native form.
function installCloudflare() {
  const form=document.querySelector<HTMLFormElement>("#cloudflare-settings");
  if (!form) return;
  const labels=form.dataset;
  const token=form.querySelector<HTMLInputElement>('[name="token"]')!;
  const restore=form.querySelector<HTMLInputElement>('[name="useDeploymentToken"]');
  const csrf=form.querySelector<HTMLInputElement>('[name="csrf"]')!.value;
  const zone=form.querySelector<HTMLInputElement>('[name="zone"]')!;
  const currentZone=zone.value;
  const suffix=form.querySelector<HTMLInputElement>('[name="suffix"]')!;
  const choices=form.querySelector<HTMLSelectElement>("#cf-zones")!;
  const suggestions=form.querySelector<HTMLDataListElement>("#cf-domains")!;
  const load=form.querySelector<HTMLButtonElement>("#cf-load")!;
  const test=form.querySelector<HTMLButtonElement>("#cf-test")!;
  const zoneStatus=form.querySelector<HTMLElement>("#cf-zone-status")!;
  const testStatus=form.querySelector<HTMLElement>("#cf-test-status")!;
  type Zone={id:string;name:string;status:string};
  let zones:Zone[]=[];
  let loading:AbortController|undefined;
  let testing:AbortController|undefined;
  const isZone=(value:unknown):value is Zone=>{
    const row=value as Partial<Zone>|null;
    return !!row && typeof row.id==="string" && typeof row.name==="string" && typeof row.status==="string";
  };
  function credentials() {
    if (restore?.checked) return {useDeploymentToken:true};
    return token.value ? {token:token.value} : {};
  }
  async function send(path:string,body:object,controller:AbortController) {
    const response=await fetch(path,{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",
      headers:{"Content-Type":"application/json","X-CSRF-Token":csrf},body:JSON.stringify(body),
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)])});
    const result=await response.json() as {error?:unknown;zones?:unknown;zone?:unknown;dnsRead?:boolean};
    if (!response.ok) {
      const error=typeof result.error==="string" && result.error.length<=300 && (!token.value || !result.error.includes(token.value))
        ? result.error : labels.error;
      return {error};
    }
    return result;
  }
  function invalidateTest() {
    testing?.abort();
    testing=undefined;
    test.disabled=false;
    testStatus.textContent="";
  }
  function matchZone() {
    const selected=zones.find(z=>z.id===zone.value.trim().toLowerCase());
    choices.value=selected?.id ?? "";
    suggestions.replaceChildren();
    if (selected) suggestions.append(new Option(selected.name,selected.name));
    return selected;
  }
  function invalidateToken() {
    loading?.abort();
    loading=undefined;
    zones=[];
    choices.replaceChildren(new Option(labels.manual,""));
    choices.disabled=true;
    suggestions.replaceChildren();
    load.disabled=false;
    zoneStatus.textContent=labels.tokenHint!;
    invalidateTest();
  }
  async function listZones(automatic:boolean) {
    invalidateToken();
    const controller=new AbortController();
    loading=controller;
    load.disabled=true;
    zoneStatus.textContent=labels.loading!;
    try {
      // The initial request always uses the existing token, even with browser autofill.
      const result=await send("zones.json",automatic?{}:credentials(),controller);
      if (controller.signal.aborted) return;
      if (typeof result.error==="string") { zoneStatus.textContent=result.error; return; }
      if (!Array.isArray(result.zones) || !result.zones.every(isZone)) throw new Error();
      zones=result.zones.slice().sort((a,b)=>a.name.localeCompare(b.name));
      for(const row of zones) choices.add(new Option(row.name+" · "+row.status,row.id));
      choices.disabled=!zones.length;
      matchZone();
      const resolved=zones.find(z=>z.id===currentZone);
      const summary=document.querySelector("[data-current-zone]");
      if(automatic && resolved && summary)summary.textContent=resolved.name;
      zoneStatus.textContent=zones.length ? labels.loaded+" · "+zones.length : labels.empty!;
    } catch { if(!controller.signal.aborted)zoneStatus.textContent=labels.error!; }
    finally { if(loading===controller){loading=undefined;load.disabled=false} }
  }
  async function testConnection() {
    if(!zone.reportValidity()||!suffix.reportValidity())return;
    invalidateTest();
    const controller=new AbortController();
    testing=controller;
    test.disabled=true;
    testStatus.textContent=labels.test!;
    try {
      const result=await send("test.json",{...credentials(),zone:zone.value.trim(),suffix:suffix.value.trim()},controller);
      if(controller.signal.aborted)return;
      if(typeof result.error==="string"){testStatus.textContent=result.error;return}
      if(!isZone(result.zone)||result.dnsRead!==true)throw new Error();
      testStatus.textContent=labels.ok+" "+result.zone.name+" · "+result.zone.status;
    } catch { if(!controller.signal.aborted)testStatus.textContent=labels.error!; }
    finally { if(testing===controller){ testing=undefined;test.disabled=false } }
  }
  token.addEventListener("input",invalidateToken);
  restore?.addEventListener("change",()=>{
    if(restore.checked)token.value="";
    invalidateToken();
  });
  zone.addEventListener("input",()=>{invalidateTest();matchZone()});
  suffix.addEventListener("input",invalidateTest);
  choices.addEventListener("change",()=>{
    invalidateTest();
    const selected=zones.find(item=>item.id===choices.value);
    if(!selected){zone.focus();return}
    const changed=zone.value!==selected.id;
    zone.value=selected.id;
    if(changed||!suffix.value)suffix.value=selected.name;
    matchZone();
  });
  load.addEventListener("click",()=>void listZones(false));
  test.addEventListener("click",()=>void testConnection());
  form.querySelector<HTMLElement>("[data-zone-tools]")!.hidden=false;
  test.hidden=false;
  void listZones(true);
}
export const cloudflareScript="("+installCloudflare.toString()+")();";
