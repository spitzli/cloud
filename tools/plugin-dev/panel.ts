import {createConnectTransport} from "@connectrpc/connect-web";
import {createPluginContext} from "@spitzli/plugin";
import {VirtualMachines} from "@spitzli/hetzner";

import de from "./de.json" with {type:"json"};
const german = new URLSearchParams(location.search).get("lang")==="de";
const tr=(s:keyof typeof de)=>german?de[s]:s;
if(german) {
  document.documentElement.lang="de";
  for(const node of document.querySelectorAll("[data-tr]"))node.textContent=tr(node.textContent as keyof typeof de);
}
const transport=createConnectTransport({baseUrl:location.origin});
const byId=(id:string)=>document.getElementById(id)!;
const select=byId("scenario") as HTMLSelectElement;
const status=byId("status");
const form=document.querySelector("form")!;
type State={scope:import("@spitzli/plugin").PluginScope;mode:string;plugins:string[];scenario:string;scenarios:string[];methods:string[];events:{method:string;code:number;durationMs:number}[]};
function list(id:string,lines:string[]){
  byId(id).replaceChildren(...lines.map(text=>Object.assign(document.createElement("li"),{textContent:text})));
}
let scope:State["scope"];
let generation=0;
async function refresh(){
  const current=++generation;
  const vm=createPluginContext({services:[VirtualMachines],transport,scope,
    auth:{subject:"10001",permissions:["read"]}}).client(VirtualMachines);
  list("catalog",[]);
  status.textContent=tr("Loading profiles…");
  try{
    const {profiles}=await vm.listProfiles({});
    if(current!==generation)return;
    list("catalog",profiles.map(p=>[p.name,p.serverType,p.location,p.cores+" vCPU",p.diskGb+" GB",p.monthlyPriceEur+" EUR"].join(" · ")));
    status.textContent=tr("Profiles")+" · "+profiles.length;
  }catch(error){if(current!==generation)return;list("catalog",[]);status.textContent=String(error)}
}
function calls(state:State){
  list("calls",state.events.slice(-8).reverse().map(e=>[e.method,e.code?tr("Error")+" "+e.code:"OK",e.durationMs+" ms"].join(" · ")));
}
let epoch=0;
async function render(reset=false){
  ++epoch;
  ++generation;
  if(reset)status.textContent=tr("Resetting sandbox…");
  const response=await fetch("/__sandbox"+(reset?"?scenario="+encodeURIComponent(select.value):""),reset?{method:"POST",headers:{"X-Sandbox-Action":"reset"}}:{});
  if(!response.ok)throw Error(tr("Unable to load sandbox"));
  const state=await response.json() as State;
  calls(state);
  scope=state.scope;
  byId("mode").textContent=[state.mode,tr("Local fixtures"),scope.kind,scope.id].filter(Boolean).join(" · ");
  byId("plugins").textContent=state.plugins.join(" · ");
  byId("origin").textContent=location.origin;
  select.replaceChildren(...state.scenarios.map(s=>new Option(s,s)));
  select.value=state.scenario;
  list("methods",state.methods);
  byId("profiles").hidden=scope.kind==="account"||!state.plugins.includes("hetzner");
  if(!byId("profiles").hidden)await refresh();
  else status.textContent=state.scenario;
}
const fail=(error:unknown)=>{status.textContent=String(error)};
const button=form.querySelector("button")!;
const refreshButton=byId("refresh") as HTMLButtonElement;
function reload(reset:boolean){
  button.disabled=select.disabled=refreshButton.disabled=true;
  render(reset).catch(fail).finally(()=>{button.disabled=select.disabled=refreshButton.disabled=false});
}
form.onsubmit=event=>{event.preventDefault();reload(true)};
refreshButton.onclick=()=>void refresh();
reload(false);
async function poll(){
  const current=epoch;
  if(!document.hidden&&!button.disabled){
    try{
      const response=await fetch("/__sandbox");
      if(!response.ok)throw Error(tr("Unable to load sandbox"));
      const state=await response.json() as State;
      if(epoch===current)calls(state);
    }catch{
      if(epoch===current)list("calls",[tr("Unable to load sandbox")]);
      setTimeout(()=>void poll(),10000);
      return;
    }
  }
  setTimeout(()=>void poll(),1500);
}
setTimeout(()=>void poll(),1500);
