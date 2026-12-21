import {operatorCan} from "../console/i18n.js";
import { settingsMatch } from "./live-store.js";
import { readFileSync } from "node:fs";
import { sameSecret, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { escaping as e, go, page } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";
import { InvalidSetting, Outdated, values, type Values } from "./provider-settings.js";
import { applyCloudflare, previousCloudflare, current, featureNames, initial, livePaths, normalize, visible, type LivePaths } from "./cloudflare-store.js";
import { cloudflareApi, CloudflareDenied, DomainMismatch, InactiveZone } from "./cloudflare-api.js";
import { cloudflarePage } from "./cloudflare-view.js";

const route="/plugins/cloudflare/settings";
export const cfHelpers=["/plugins/cloudflare/zones.json","/plugins/cloudflare/test.json"];
const pick=(v:unknown)=>typeof v==="string"?v.trim():"";
class InUse extends Error {}
class OfferingConflict extends Error {}
type Session={accessToken:string;csrf:string};
type Context={config:ConsoleConfig;fetcher:Fetch;request:Request;session:Session};

async function checkDomain(ctx:Context,suffix:string,requestId:string) {
  async function get(path:string) {
    const response=await ctx.fetcher(ctx.config.coreOrigin+"/v1/operator/"+path,{
      redirect:"error",signal:AbortSignal.timeout(6000),
      headers:{authorization:"Bearer "+ctx.session.accessToken,"x-request-id":requestId}});
    if(!response.ok)throw new Error("Cannot verify dependencies");
    return values(await response.json());
  }
  let cursor="";
  for(let i=0;i<100;i++){
    const data=await get("instances"+(cursor?"?after="+cursor:""));
    if(!Array.isArray(data.items)||data.items.some(x=>values(x).state!=="deleted"))throw new InUse();
    if(data.nextCursor===null || data.nextCursor===undefined)break;
    if(i===99||typeof data.nextCursor!=="string"||!/^\d{1,19}$/.test(data.nextCursor))throw new InUse();
    cursor=data.nextCursor;
  }
  const {offerings}=await get("offerings");
  if(!Array.isArray(offerings))throw new OfferingConflict();
  for(const entry of offerings){
    const {activeRevision,revisions}=values(entry);
    if(activeRevision===null)continue;
    if(!Array.isArray(revisions)||typeof activeRevision!=="number")throw new OfferingConflict();
    const active:unknown=revisions.find(r=>values(r).revision===activeRevision);
    if(!active)throw new OfferingConflict();
    const target=values(values(values(active).spec).target);
    if(target.runner==="dedicated-vm" && target.address_domain!==suffix)throw new OfferingConflict();
  }
}

function credential(data:Values,previous:string|null) {
  const token=pick(data.token);
  if((data.token!==undefined&&typeof data.token!=="string") ||
     (data.useDeploymentToken!==undefined&&typeof data.useDeploymentToken!=="boolean") ||
     (token && data.useDeploymentToken))throw new InvalidSetting();
  return data.useDeploymentToken ? null : token || previous;
}

// Called only after the shared named staff check. No user-controlled hosts or redirects.
export async function cloudflareSettings(ctx:Context, requestId:string, status:()=>Promise<string>, p:LivePaths=livePaths){
  const {request,session,fetcher}=ctx;
  const url=new URL(request.url);
  const api=url.pathname===route+".json";
  const helper=cfHelpers.includes(url.pathname);
  const html=url.pathname===route;
  const headers={"Cache-Control":"private, no-store, no-transform","X-Content-Type-Options":"nosniff","X-Request-Id":requestId,Vary:"Cookie, Accept-Language"};
  function error(code:number,message:string) {
    if(!html)return Response.json({error:message,requestId},{status:code,headers});
    return page("Cloudflare",`<section><p role="alert">${e(message)}</p><a href="${route}">${tr("Provider settings")}</a></section>`,
      code,{parent:{href:"/plugins",label:tr("Back to plugins")}});
  }
  if(!api&&!helper&&!html)return error(404,tr("Provider settings unavailable"));
  try {
    const doc=current(p);
    const state={...visible(doc),previousRevision:previousCloudflare(p)?.revision};
    if(request.method==="GET"&&!helper) {
      if(html)return cloudflarePage(state,session.csrf,await status(),url.searchParams.get("saved")==="1");
      return Response.json({...state,active:state,settings:{zone:state.zone,suffix:state.suffix,features:state.features},
        info:{suffix:state.suffix,zoneConfigured:true},pending:false,conflict:false},
        {headers:{...headers,ETag:state.etag,"X-CSRF-Token":session.csrf}});
    }
    if(request.method!==(api?"PUT":"POST"))return error(405,tr("Access denied"));
    if(request.headers.get("origin")!==ctx.config.origin)return error(403,tr("Access denied"));
    const mime=request.headers.get("content-type")?.split(";")[0]?.trim();
    if(mime!==(html?"application/x-www-form-urlencoded":"application/json"))throw new InvalidSetting();
    const bytes=await request.arrayBuffer();
    if(bytes.byteLength>32768)throw new InvalidSetting();
    const body=new TextDecoder().decode(bytes);
    let data:Values;
    let match:string;
    if(html){
      const form=new URLSearchParams(body);
      if(!sameSecret(form.get("csrf")??"",session.csrf))return error(403,tr("Access denied"));
      if([...form.keys()].some(k=>form.getAll(k).length!==1))throw new InvalidSetting();
      match=form.get("etag")??"";
      if(form.get("action")==="rollback")data={rollback:true};
      else {
      if(form.get("action")!=="save"||!form.has("zone")||!form.has("suffix"))throw new InvalidSetting();
      data={zone:form.get("zone"),suffix:form.get("suffix"),token:form.get("token")??"",
        useDeploymentToken:form.get("useDeploymentToken")==="yes",features:featureNames.filter(k=>k==="address"||form.get(k)==="yes")};
      }
    } else {
      if(!sameSecret(request.headers.get("x-csrf-token")??"",session.csrf))return error(403,tr("Access denied"));
      match=settingsMatch(request);
      data=values(JSON.parse(body));
      if(Object.keys(data).some(k=>!["token","useDeploymentToken","zone","suffix","features","reset","rollback"].includes(k)))throw new InvalidSetting();
    }
    if(!helper&&match!==state.etag)throw new Outdated();
    if(data.reset!==undefined && (!api||data.reset!==true||Object.keys(data).length!==1))throw new InvalidSetting();
    if(data.rollback!==undefined && (helper||data.rollback!==true||Object.keys(data).length!==1))throw new InvalidSetting();
    const previous=data.rollback?previousCloudflare(p):undefined;
    if(data.rollback&&!previous)throw new Outdated();
    const token=previous?previous.token:data.reset?null:credential(data,doc.token);
    const cf=cloudflareApi(fetcher,token??readFileSync(p.token,"utf8").trim());
    if(url.pathname===cfHelpers[0])return Response.json({zones:await cf.list()},{headers});
    const zone=pick(data.zone??doc.zone).toLowerCase();
    const suffix=pick(data.suffix??doc.suffix).toLowerCase().replace(/\.$/,"");
    const next=normalize({...(previous??(data.reset?initial(p):{zone,suffix,features:data.features??doc.features,token})),revision:doc.revision+1});
    const tested=await cf.test(next.zone,next.suffix);
    if(helper)return Response.json(tested,{headers});
    if(next.zone!==doc.zone||next.suffix!==doc.suffix){
      if(!operatorCan("operator.instances.read")||!operatorCan("operator.offerings.read"))return error(403,tr("Changing the zone or domain also requires permission to view instances and offerings."));
      await checkDomain(ctx,next.suffix,requestId);
    }
    const saved=applyCloudflare(p,match,next);
    console.info(JSON.stringify({event:"cloudflare_settings_applied",requestId,revision:saved.revision,
      credentialChanged:token!==doc.token,domainChanged:next.suffix!==doc.suffix,zoneChanged:next.zone!==doc.zone}));
    if(html)return go(route+"?saved=1");
    return Response.json({...saved,active:saved,settings:{zone:saved.zone,suffix:saved.suffix,features:saved.features},pending:false},
      {headers:{...headers,ETag:saved.etag}});
  }catch(err){
    if(err instanceof CloudflareDenied)return error(403,tr("Cloudflare denied access. Check the token, zone and DNS permissions."));
    if(err instanceof DomainMismatch)return error(422,tr("The address domain must belong to the selected zone."));
    if(err instanceof InactiveZone)return error(422,tr("Activate this zone in Cloudflare before using it."));
    if(err instanceof InUse)return error(409,tr("Migrate existing instances before changing the DNS zone or address domain."));
    if(err instanceof OfferingConflict)return error(409,tr("Update the address domain of active Dedicated VM offerings first."));
    if(err instanceof Outdated)return error(412,tr("Settings changed. Reload before saving."));
    if(err instanceof InvalidSetting || err instanceof SyntaxError)return error(400,tr("Check the provider settings."));
    return error(503,tr("Cloudflare could not be verified. No changes were applied."));
  }
}
