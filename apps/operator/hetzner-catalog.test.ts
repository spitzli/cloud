import { expect,test } from "bun:test";
import { fetchServerTypes, makeCatalog } from "./hetzner-catalog.js";
import type { Fetch } from "../console/auth.js";

const fsn={name:"fsn1",available:true,recommended:true,deprecation:null};
const site={...fsn,name:"hel1",available:false};
const arm={name:"cax11",architecture:"arm",cores:2,memory:4,disk:40,locations:[fsn,site]};
const x86={...arm,name:"cx23",architecture:"x86",locations:[{...fsn,available:false}, {...site,available:true,deprecation:{}}]};

test("all architectures and per-location availability survive pagination, credentials stay server-side",async()=>{
  let calls=0;
  const fetcher:Fetch=(url,init)=>{
    ++calls;
    expect(url).toBe("https://api.hetzner.cloud/v1/server_types?per_page=50&page="+calls);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    const rows=calls===1?[{...arm,internal:"sensitive"}]:[x86,{...arm,architecture:"riscv64",name:"future"}];
    return Promise.resolve(Response.json({server_types:rows,meta:{pagination:{next_page:calls===1?2:null}}}));
  };
  const items=await fetchServerTypes(fetcher,"fixture");
  expect(items.map(x=>x.architecture)).toEqual(["arm","x86","riscv64"]);
  expect(items[0]?.available).toEqual(["fsn1"]);
  expect(items[0]?.sites).toEqual(["fsn1","hel1"]);
  expect(items[1]?.deprecated).toEqual(["hel1"]);
  expect(items[1]?.available).toEqual([]);
  expect(JSON.stringify(items)).not.toContain("sensitive");
});

test("concurrent reads share a bounded cache and outages do not serve stale availability",async()=>{
  let time=0,calls=0;
  const get=makeCatalog(()=>Promise.resolve("fixture"),()=>time);
  const fetcher:Fetch=()=>{
    calls++;
    return Promise.resolve(calls===2?new Response(null,{status:429}):Response.json({server_types:[arm]}));
  };
  await Promise.all([get(fetcher),get(fetcher)]);
  expect(calls).toBe(1);
  time=60001;
  expect(await get(fetcher).catch((err: Error)=>err.message)).toContain("unavailable");
  time+=5001;
  expect(await get(fetcher)).toHaveLength(1);
  expect(calls).toBe(3);
  const failure=await fetchServerTypes(()=>Promise.resolve(Response.json({server_types:[],meta:{pagination:{next_page:1}}})),"fixture").catch((err: Error)=>err.message);
  expect(failure).toContain("pagination");
});
