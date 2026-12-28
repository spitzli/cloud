import { readFile } from "node:fs/promises";
import type { Fetch } from "../console/auth.js";

export const catalogPath = "/plugins/hetzner/server-types.json";
export type ServerType = {
  name: string; cores: number; memory: number; disk: number;
  architecture: string; sites: string[]; available: string[]; recommended: string[]; deprecated: string[];
};
type TypeRow = {
  name: string; architecture: string; cores: number; memory: number; disk: number;
  locations: Array<{ name: string; available: boolean; recommended: boolean; deprecation: unknown }>;
};

export async function fetchServerTypes(fetcher: Fetch, key: string): Promise<ServerType[]> {
  if (!key || !/^[!-~]{1,256}$/.test(key)) throw new Error("Missing Hetzner credential");
  const signal = AbortSignal.timeout(6000);
  const items: ServerType[] = [];
  for (let page = 1; page <= 20; page++) {
    const response = await fetcher("https://api.hetzner.cloud/v1/server_types?per_page=50&page=" + page, {
      headers: { authorization: "Bearer " + key, accept: "application/json" }, signal, redirect: "error",
    });
    if (!response.ok) throw new Error("Hetzner catalog unavailable");
    const result = await response.json() as {server_types: TypeRow[]; meta?: { pagination?: { next_page?: number|null } }};
    if (!Array.isArray(result.server_types)) throw new Error("Invalid Hetzner catalog");
    for (const row of result.server_types) {
      if (typeof row.architecture !== "string" || !/^[a-z0-9_-]{1,24}$/.test(row.architecture) ||
          typeof row.name !== "string" ||
          !/^[a-z0-9][a-z0-9-]{0,62}$/.test(row.name) || !Array.isArray(row.locations) ||
          ![row.cores,row.memory,row.disk].every(n=>Number.isFinite(n) && n>0)) continue;
      const sites = row.locations.filter(l=>typeof l.name === "string" && /^[a-z0-9-]{1,32}$/.test(l.name));
      if (sites.length) items.push({name:row.name,cores:row.cores,memory:row.memory,disk:row.disk,
        architecture:row.architecture,sites:sites.map(l=>l.name),
        deprecated:sites.filter(l=>l.deprecation!=null).map(l=>l.name),
        available:sites.filter(l=>l.available===true && l.deprecation==null).map(l=>l.name),
        recommended:sites.filter(l=>l.recommended===true).map(l=>l.name)});
    }
    const next = result.meta?.pagination?.next_page;
    if (next == null) return items;
    if (next !== page+1) break;
  }
  throw new Error("Unexpected Hetzner pagination");
}

// One management installation per process. Cache public capacity metadata only.
export function makeCatalog(credential: () => Promise<string>, clock = Date.now) {
  let pending: Promise<ServerType[]> | undefined;
  let expires = 0;
  return (fetcher: Fetch) => {
    if (!pending || clock() >= expires) {
      expires = clock() + 60_000;
      pending = credential().then(key=>fetchServerTypes(fetcher,key)).catch(error=>{
        expires = clock()+5000;
        throw error;
      });
    }
    return pending;
  };
}

export const serverTypes = makeCatalog(async () =>
  (await readFile("/run/spitzli/vendor/hetzner-api","utf8")).trim());
