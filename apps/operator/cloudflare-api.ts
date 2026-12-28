import type { Fetch } from "../console/auth.js";
import { validDomain } from "./cloudflare-store.js";
import { InvalidSetting, values } from "./provider-settings.js";

type Zone = {id:string;name:string;status:string};
export class CloudflareDenied extends Error {}
export class DomainMismatch extends Error {}
export class InactiveZone extends Error {}
function zone(raw:unknown):Zone {
  const {id,name,status}=values(raw);
  if(typeof id!=="string"||!/^[a-f0-9]{32}$/.test(id)||typeof name!=="string"||!validDomain(name)||
    typeof status!=="string"||!/^[a-z_]{1,40}$/.test(status))throw new Error("Unexpected zone");
  return {id,name,status};
}
export function cloudflareApi(fetcher:Fetch, token:string) {
  if(!/^[!-~]{1,4096}$/.test(token))throw new InvalidSetting();
  const signal=AbortSignal.timeout(15000);
  async function get(path:string) {
    const response=await fetcher("https://api.cloudflare.com/client/v4/zones"+path,{
      redirect:"error",signal,headers:{authorization:"Bearer "+token,accept:"application/json","cache-control":"no-store"}});
    if([401,403,404].includes(response.status))throw new CloudflareDenied();
    if(!response.ok)throw new Error("Cloudflare unavailable");
    const result=values(await response.json());
    if(result.success!==true)throw new CloudflareDenied();
    return result;
  }
  return {
    async list() {
      const zones:Zone[]=[];
      for(let page=1;page<=100;page++){
        const result=await get("?per_page=50&page="+page);
        if(!Array.isArray(result.result))throw new Error("Invalid zone list");
        zones.push(...result.result.map(zone));
        const count=values(result.result_info??{}).total_pages;
        if(!result.result.length || (typeof count==="number"?count<=page:result.result.length<50)){
          return zones.sort((a,b)=>a.name.localeCompare(b.name));
        }
      }
      throw new Error("Zone catalog too large");
    },
    async test(id:string,domain:string) {
      if(!/^[a-f0-9]{32}$/.test(id)||!validDomain(domain))throw new InvalidSetting();
      const selected=zone((await get("/"+id)).result);
      if(selected.id!==id || (domain!==selected.name && !domain.endsWith("."+selected.name)))throw new DomainMismatch();
      if(selected.status!=="active")throw new InactiveZone();
      const records=await get("/"+id+"/dns_records?per_page=1");
      if(!Array.isArray(records.result))throw new CloudflareDenied();
      return {zone:selected,dnsRead:true};
    },
  };
}
