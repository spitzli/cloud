import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { liveStore } from "./live-store.js";
import { InvalidSetting, Outdated, paths, values } from "./provider-settings.js";

export type CloudflareConfig = {
  revision:number;
  zone:string;
  suffix:string;
  features:string[];
  token:string|null;
};
export const featureNames = ["address","proxy","records","tunnel"];
export const livePaths = {
  source: join(paths.runtime,"cloudflare.yml"),
  state: join(paths.state,"cloudflare-live.sealed"),
  key: "/run/cloudflare-key/key",
  runtime: "/run/cloudflare-live/current.json",
  token: "/run/spitzli/vendor/cloudflare-api",
};
export type LivePaths = typeof livePaths;
const audience="spitzli/cloudflare-live/v1";
export function validDomain(name:string) {
  return name.length<=180 && name.includes(".") && name.split(".").every(label=>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
export function normalize(raw:unknown):CloudflareConfig {
  const {revision,zone,suffix,features,token}=values(raw);
  if(typeof revision!=="number"||!Number.isSafeInteger(revision)||revision<0||
    typeof zone!=="string"||!/^[a-f0-9]{32}$/.test(zone)||
    typeof suffix!=="string"||!validDomain(suffix)||
    (token!==null && (typeof token!=="string"||!/^[!-~]{1,4096}$/.test(token)))||
    !Array.isArray(features)||!features.includes("address")||
    features.some(k=>typeof k!=="string"||!featureNames.includes(k))||
    new Set(features).size!==features.length)throw new InvalidSetting();
  return {revision,zone,suffix,features:featureNames.filter(k=>features.includes(k)),token};
}
const store=(p:LivePaths)=>liveStore(p,audience,normalize);
export const previousCloudflare=(p:LivePaths)=>store(p).previous();
export function initial(p:LivePaths) {
  const cfg=values(Bun.YAML.parse(readFileSync(p.source,"utf8")));
  return normalize({revision:0,zone:cfg.zone,suffix:cfg.suffix,features:cfg.features,token:null});
}
export function prepareCloudflare(p:LivePaths=livePaths) {
  store(p).prepare(()=>initial(p));
}
export function current(p:LivePaths) {return store(p).current()}
export function visible(c:CloudflareConfig) {
  const publicFields={revision:c.revision,zone:c.zone,suffix:c.suffix,features:c.features,customToken:c.token!==null};
  return {...publicFields,etag:'"'+createHash("sha256").update(JSON.stringify(publicFields)).digest("hex")+'"'};
}
export function applyCloudflare(p:LivePaths,ifMatch:string,candidate:CloudflareConfig) {
  const before=current(p);
  if(visible(before).etag!==ifMatch||candidate.revision!==before.revision+1)throw new Outdated();
  return visible(store(p).commit(before.revision,candidate));
}
