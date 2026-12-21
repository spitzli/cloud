import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import type { Cache } from "@spitzli/cache";
import type { Databases, DatabaseSpec } from "@spitzli/database";
import type { Container, WorkloadLogs, DomainRoutes } from "@spitzli/hosting";
import type { Publisher } from "@spitzli/rabbitmq";
import type { Clusters } from "@spitzli/rancher";
import type { EventConsumer } from "@spitzli/plugin-events";
import type { PluginControl } from "@spitzli/plugin-control";
import type { Inference } from "@spitzli/ai";

function requireKey(key: string) {
  if (!key) throw new ConnectError("Missing fixture key", Code.InvalidArgument);
  return key;
}

export function infrastructure(scenario: string): Record<string,object> {
  const empty = scenario === "empty";
  const cache = new Map<string,{value:Uint8Array; expires:number}>();
  const cacheService: ServiceImpl<typeof Cache> = {
    get({key,maxBytes}) {
      const row = cache.get(requireKey(key));
      if (!row || row.expires <= Date.now()) return {};
      if (maxBytes && row.value.length > maxBytes) throw new ConnectError("Entry too large",Code.ResourceExhausted);
      return {value:row.value};
    },
    put({key,value,ttlMs}) {
      cache.set(requireKey(key), {value:value.slice(),expires:ttlMs ? Date.now()+Number(ttlMs) : Infinity});
      return {};
    },
    evict({key}) { cache.delete(requireKey(key)); return {}; },
  };
  const deployments = new Map<string,number>();
  const container: ServiceImpl<typeof Container> = {
    inspectCapabilities: () => ({contract:"1.0.0",maxReplicas:4,privateHttp:true}),
    validateConfig: r => ({valid:!!r.instance}),
    ensure({resource,generation,project}) {
      deployments.set(JSON.stringify([project,requireKey(resource)]),generation);
      return {state:1,generation};
    },
    observe({resource,project}) {
      const generation=deployments.get(JSON.stringify([project,requireKey(resource)]));
      return generation===undefined ? {state:3} : {state:1,generation};
    },
    delete({resource,project}) {
      deployments.delete(JSON.stringify([project,requireKey(resource)]));
      return {state:2};
    },
  };
  const retired = new Set<string>();
  const routes:ServiceImpl<typeof DomainRoutes>={
    reconcileDomainRoute({assignment,project,withdraw}){
      const key=JSON.stringify([requireKey(project),requireKey(assignment)]);
      if(withdraw)retired.add(key);
      return {state:retired.has(key)?3:2};
    },
  };
  const logs: ServiceImpl<typeof WorkloadLogs> = {
    async *readRuntimeLogs() {
      if (!empty) yield await Promise.resolve({source:"demo",channel:1 as const,message:"Ready on port 8080"});
    },
  };
  const databases = new Map<string,Pick<DatabaseSpec,"databaseId"|"region"|"engineVersion"|"storageBytes">&{revision:bigint}>();
  if(!empty) databases.set("demo",{databaseId:"demo",region:"eu-central",engineVersion:"17",storageBytes:1073741824n,revision:1n});
  const operations = new Map<string,{resourceId:string;operationId:string;revision:bigint;phase:3}>();
  const database: Partial<ServiceImpl<typeof Databases>> = {
    inspect:()=>({contractVersion:"1.0.0",regions:["eu-central"],capabilities:["ensure","get"]}),
    ensure({databaseId,engineVersion,storageBytes,region,change}) {
      const operationId = requireKey(change?.operationId ?? "");
      const previous = operations.get(operationId);
      if (previous) {
        if(previous.resourceId!==databaseId) throw new ConnectError("Operation conflict",Code.AlreadyExists);
        return previous;
      }
      const current = databases.get(requireKey(databaseId))?.revision ?? 0n;
      if(change?.expectedRevision!==undefined && current!==change.expectedRevision) throw new ConnectError("Stale revision",Code.Aborted);
      const revision=current+1n;
      databases.set(databaseId,{databaseId,engineVersion,storageBytes,region,revision});
      const result = {resourceId:databaseId,operationId,revision,phase:3 as const};
      operations.set(operationId,result);
      return result;
    },
    get({resourceId}) {
      const db = databases.get(resourceId);
      if (!db) throw new ConnectError("Database not found",Code.NotFound);
      return {databaseId:db.databaseId,revision:db.revision,engineVersion:db.engineVersion,observedRegion:db.region,
        allocatedBytes:db.storageBytes,endpointHost:"db.example.invalid",port:5432,ready:true};
    },
    getOperation({operationId}) {
      const result=operations.get(operationId);
      if (!result) throw new ConnectError("Unknown operation",Code.NotFound);
      return result;
    },
  };
  const publisher: ServiceImpl<typeof Publisher> = {publish: ({message})=>({messageId:requireKey(message?.messageId??"")})};
  const cluster: ServiceImpl<typeof Clusters> = {
    inspect:()=>({provider:"rancher",reachable:true}),
    ensureRegistration:()=>({externalId:"local-cluster"}),
    ensureFleet:()=>({gitRepo:"local",revision:"demo"}),
  };
  const events: ServiceImpl<typeof EventConsumer> = {deliver:()=>({disposition:1})};
  const plugin: Partial<ServiceImpl<typeof PluginControl>> = {
    readConfiguration:({installationId})=>({installationId,revision:1n}),
  };
  const inference: Partial<ServiceImpl<typeof Inference>> = {
    listModels:()=>({models:empty?[]:[{bindingId:"demo",revision:"1",region:"eu-central",contextTokens:4096}]}),
  };
  return {DomainRoutes:routes,Cache:cacheService,Container:container,WorkloadLogs:logs,Databases:database,Publisher:publisher,Clusters:cluster,
    EventConsumer:events,PluginControl:plugin,Inference:inference};
}
