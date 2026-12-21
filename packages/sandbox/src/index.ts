import { type DescService, type Message } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport, type ConnectRouter, type Interceptor } from "@connectrpc/connect";
import { createPluginContext, defineSandbox, type PluginContextOptions, type SandboxDefinition } from "@spitzli/plugin";
import { projectStatus } from "./project-status.js";
import { stripe } from "./stripe.js";
import { business } from "./business.js";
import { resources } from "./resources.js";
import { infrastructure } from "./infrastructure.js";
import { fixtures } from "./fixtures.js";
import { hetzner } from "./hetzner.js";
import { services } from "./services.js";

export {services};
export type PluginId = keyof typeof services;
export const installationId = "9007199254740993";
const common = ["populated","empty","offline","permission-denied","rate-limited","read-only","slow"];
export function scenarios(id: PluginId) {
  switch (id) {
    case "hetzner":return [...common,"provisioning","unavailable"];
    case "stripe":case "billing":return [...common,"past-due","payment-failed","unconfigured"];
    default:return [...common];
  }
}

export type SandboxOptions = {
  plugins?: readonly PluginId[];
  definitions?: readonly (Omit<SandboxDefinition<DescService>, "create"> & {create(scenario:string):object})[];
  scenario?: string;
  scope?: PluginContextOptions["scope"];
  locale?: string;
  routes?: PluginContextOptions["routes"];
  theme?: PluginContextOptions["theme"];
  /** Allows a UI harness to record timings without receiving payloads or headers. */
  onCall?: (event: {method:string; code:Code|0; durationMs:number})=>void;
};
const reads = new Set(["getStatus","listProducts","getConfiguration","inspect","inspectCapabilities","describe","catalog","observe","snapshot","audit","invoices",
  "listModels","listProfiles","listVolumes","listSnapshots","listRecords","listBuckets","readMetrics","readRuntimeLogs",
  "resolve","getExport","getDelivery","listCases","queryMetrics","lookupTrace","read","get","getOperation","getOrganization","listOrganizations","listOrganizationMembers","listOrganizationGroups",
  "listGroupMembers","getAccount","readSetting","readConfiguration","readInstallation","entitlement","quote"]);

function checkScope(input: Message, scope: PluginContextOptions["scope"]) {
  const request = input as Message & Call & {installationId?:string;call?:Call;change?:{call?:Call};project?:string|{value:string}};
  type Call = {installationId?:string;scope?:{target?:{case:string;value:unknown}}};
  const call = request.call ?? request.change?.call ?? request;
  const id = request.installationId || call?.installationId;
  const target=call?.scope?.target;
  const project = (typeof request.project==="object" ? request.project.value : request.project) ?? (target?.case==="projectId" ? target.value : undefined);
  if(scope.kind==="account" && (!scope.id || !("subject" in input) || input.subject!==scope.id))
    throw new ConnectError("Outside this account",Code.PermissionDenied);
  if ((id && id !== installationId) || (scope.kind==="project" &&
      ((project!==undefined && scope.id!==project) || (target?.case && target.case!=="projectId"))))
    throw new ConnectError("Outside this fixture",Code.PermissionDenied);
}

function delay(signal:AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);reject(new ConnectError("Canceled",Code.Canceled))};
    const timer=setTimeout(()=>{signal.removeEventListener("abort",abort);resolve()},3000);
    if(signal.aborted) abort();
    else signal.addEventListener("abort",abort,{once:true});
  });
}

async function* checked(messages:AsyncIterable<Message>,scope:PluginContextOptions["scope"]){
  for await (const input of messages) {
    checkScope(input,scope);
    yield input;
  }
}

function guard(scenario:string,scope:PluginContextOptions["scope"],onCall:SandboxOptions["onCall"]):Interceptor {
  return next=>async req=>{
    const start=Date.now();
    let code: Code|0=0;
    try {
      if(scenario==="offline")throw new ConnectError("Offline",Code.Unavailable);
      if(scenario==="rate-limited")throw new ConnectError("Rate limited",Code.ResourceExhausted);
      if(scenario==="permission-denied" || (scenario==="read-only" && !reads.has(req.method.localName)))
        throw new ConnectError("Not allowed",Code.PermissionDenied);
      if(scope.kind==="account" && (req.service.typeName!=="spitzli.provider.identity.v1.IdentityProvider" || req.method.name!=="GetAccount"))
        throw new ConnectError("Account fixture supports personal data only",Code.PermissionDenied);
      if(scope.kind==="project" && req.service.typeName==="spitzli.provider.identity.v1.IdentityProvider")
        throw new ConnectError("Directory access requires an operator",Code.PermissionDenied);
      if(scope.kind!=="operator" && /^(spitzli\.(billing|stripe)\.|spitzli\.plugin\.control\.)/.test(req.service.typeName))
        throw new ConnectError("Operator fixture required",Code.PermissionDenied);
      if(!req.stream)checkScope(req.message,scope);
      if(scenario==="slow")await delay(req.signal);
      return await next(req.stream?{...req,message:checked(req.message,scope)}:req);
    } catch (error) {
      code=ConnectError.from(error).code;
      throw error;
    } finally {
      onCall?.({method:req.service.typeName+"/"+req.method.name,code,durationMs:Date.now()-start});
    }
  };
}

type Implementation = object;
type Binding = {service:DescService; implementation:Implementation};

/** New instance = new in-memory state. No upstream or credential fallback exists. */
export function createSandbox(options:SandboxOptions={}) {
  const definitions=(options.definitions??[]).map(d=>defineSandbox({
    id:d.id, service:d.service, scenarios:d.scenarios, create:s=>d.create(s),
  }));
  const plugins=options.plugins??(definitions.length?[]:["hetzner"]);
  if(!plugins.length && !definitions.length)throw Error("Select at least one plugin");
  const scenario=options.scenario??"populated";
  const scope:PluginContextOptions["scope"]=Object.freeze({...options.scope??{kind:"operator"}});
  const bindings=new Map<string,Binding>();
  const bind=(service:DescService,implementation:Implementation)=>{
    if(bindings.has(service.typeName))throw Error("Select one implementation per service: "+service.typeName);
    bindings.set(service.typeName,{service,implementation});
  };
  const supported = new Set<string>();
  const selected = plugins.map(id=>{
    if(!Object.hasOwn(services,id))throw Error("Unknown plugin: "+id);
    const list=scenarios(id);
    for(const s of list)supported.add(s);
    return {id,list};
  });
  for(const d of definitions)for(const s of d.scenarios)supported.add(s);
  if(!supported.has(scenario))throw Error("Unknown scenario: "+scenario);
  const billing = plugins.some(id=>id==="billing"||id==="stripe")?business(scenario):{};
  for(const {id,list} of selected){
    const state=list.includes(scenario)?scenario:"populated";
    const implementations:Record<string,Implementation>={
      ProjectStatus:projectStatus(state),...fixtures(state),...infrastructure(state),...billing,
      ...(["cloudflare","hetzner-dns","r2","object-storage","zitadel"].includes(id)?resources(id,state):{}),
      ...(id==="hetzner"?{VirtualMachines:hetzner(state)}:{}),
    };
    for(const service of services[id]){
      const implementation=service.typeName==="spitzli.stripe.v1.Billing" ? stripe(state) : implementations[service.name]??{};
      if("inspect" in service.method && !Object.hasOwn(implementation,"inspect")) {
        const output=service.method.inspect.output.typeName;
        if(output==="spitzli.provider.runtime.v1.ProviderInfo") {
          Object.assign(implementation,{inspect:()=>({contractVersion:"1.0.0",regions:["eu-central"],capabilities:Object.keys(implementation)})});
        } else if(id==="lumaserv-compute") {
          Object.assign(implementation,{inspect:()=>({provider:id,reachable:true,features:[]})});
        }
      }
      bind(service,implementation);
    }
  }
  for(const d of definitions)bind(d.service,d.create(d.scenarios.includes(scenario)?scenario:d.scenarios[0]!));
  const routes=(router:ConnectRouter)=>{
    for(const {service,implementation} of bindings.values())
      router.service(service,implementation,{interceptors:[guard(scenario,scope,options.onCall)]});
  };
  const transport=createRouterTransport(routes);
  const permissions=scenario==="permission-denied"?[]:scenario==="read-only"||scope.kind==="account"?["read"]:["read","write"];
  const methods=[...bindings.values()].flatMap(({service,implementation})=>service.methods
    .filter(m=>Object.hasOwn(implementation,m.localName)).map(m=>service.typeName+"/"+m.name));
  const context=createPluginContext({transport,scope,routes:options.routes,locale:options.locale,theme:options.theme,auth:{subject:scope.kind==="account"&&scope.id?scope.id:"10001",permissions},
    capabilities:methods,settings:{installationId,scenario}});
  return {context,transport,routes,methods,scenarios:[...supported],scenario};
}
