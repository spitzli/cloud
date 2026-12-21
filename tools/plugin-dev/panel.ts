import {live,type Draft} from "./live.js";
import {fromJsonString,toJson, type DescMethod,type DescMethodUnary,type DescMethodStreaming,type Message} from "@bufbuild/protobuf";
import {createConnectTransport} from "@connectrpc/connect-web";
import {createClient} from "@connectrpc/connect";
import {VirtualMachines} from "@spitzli/hetzner";
import {services} from "../../packages/sandbox/src/services.js";
import type {Entry} from "./organization.js";
import {example} from "./examples.js";
import de from "./de.json" with {type:"json"};

export function mount(draft?:Draft){
  const url=new URL(location.href);
  const german=url.searchParams.get("lang")==="de";
  const tr=(s:keyof typeof de)=>german?de[s]:s;
  const byId=(id:string)=>document.getElementById(id)!;
  const search=byId("search") as HTMLInputElement;
  const select=byId("scenario") as HTMLSelectElement;
  const method=byId("method") as HTMLSelectElement;
  const input=byId("input") as HTMLTextAreaElement;
  const result=byId("result");
  const timing=byId("timing");
  const status=byId("status");
  const form=document.querySelector("form")!;
  const refreshButton=byId("refresh") as HTMLButtonElement;
  const run=byId("run") as HTMLButtonElement;
  const sample=byId("sample") as HTMLButtonElement;
  const json=(data:unknown)=>JSON.stringify(data,null,2);
  const labels:Record<string,string>={hetzner:"Hetzner Cloud",cloudflare:"Cloudflare",r2:"Cloudflare R2","hetzner-dns":"Hetzner DNS",zitadel:"ZITADEL","dedicated-vm":"Dedicated VM","object-storage":"Object Storage","github-repository":"GitHub Repository",rabbitmq:"RabbitMQ",postgres:"PostgreSQL",buildkit:"BuildKit","app-domains":"App Domains","lumaserv-compute":"LUMASERV Compute"};
  const title=(key:string)=>labels[key]??key.split("-").map(word=>word.charAt(0).toUpperCase()+word.slice(1)).join(" ");
  type State={key:string;entries:Entry[];grpc?:string;scope:import("@spitzli/plugin").PluginScope;mode:string;plugins:string[];scenario:string;scenarios:string[];methods:string[];actions:{name:string;sample:object}[];events:{method:string;code:number;durationMs:number}[]};
  type Operation={name:string;rpc?:DescMethod;sample:object};
  const wanted=url.searchParams.get("plugin");
  const prefix=wanted&&/^[a-z0-9-]+$/.test(wanted)?"/p/"+wanted:"";
  const baseUrl=location.origin+prefix;
  const transport=createConnectTransport({baseUrl});
  let state:State;
  let active:Entry;
  let operations:Operation[]=[];

  let disposed=false;
  let epoch=0;
  let version=0;
  let generation=0;
  if(german) {
    document.documentElement.lang="de";
    search.placeholder=tr("Search plugins");
    search.setAttribute("aria-label",search.placeholder);
    for(const node of document.querySelectorAll("[data-tr]"))node.textContent=tr(node.textContent as keyof typeof de);
  }
  byId("navigation").onclick=()=>{
    const open=byId("browse").toggleAttribute("data-open");
    byId("navigation").setAttribute("aria-expanded",String(open));
  };
  function navigation(){
    const nav=byId("plugins");
    nav.replaceChildren();
    for(const [label,filter] of [
      [tr("Plugins"),(e:Entry)=>!!e.repo&&e.repo===e.id],
      [tr("Additional providers"),(e:Entry)=>!!e.repo&&e.id!==e.repo],
      [tr("Other contracts"),(e:Entry)=>!e.repo],
    ] as const){
      const query=search.value.toLowerCase().trim();
      const group=state.entries.filter(e=>filter(e)&&(title(e.id)+" "+e.id).toLowerCase().includes(query)).sort((a,b)=>a.id.localeCompare(b.id));
      if(!group.length)continue;
      const details=document.createElement("details");
      details.open=label===tr("Plugins")||!!query||group.some(e=>e.id===state.key);
      details.append(Object.assign(document.createElement("summary"),{textContent:label+" · "+group.length}));
      for(const entry of group){
        const a=document.createElement("a");
        const next=new URL(url);
        next.searchParams.set("plugin",entry.id);
        next.searchParams.delete("method");
        a.href=next.href;
        a.textContent=title(entry.id);
        a.dataset.plugin=entry.id;
        if(entry.id===state.key)a.setAttribute("aria-current","page");
        const text=entry.private?tr("Private"):entry.sdk&&entry.kind!=="action"?"RPC":entry.kind==="ui"?"UI":tr("Local");
        a.append(Object.assign(document.createElement("span"),{textContent:text}));
        details.append(a);
      }
      nav.append(details);
    }
    if(!nav.childElementCount)nav.textContent=tr("No matches");
  }
  search.oninput=()=>{if(state)navigation()};
  function calls(data:Pick<State,"events">){
    const list=byId("calls");
    list.replaceChildren(...data.events.slice(-8).reverse().map(e=>{
      const row=document.createElement("li");
      row.append(Object.assign(document.createElement("code"),{textContent:e.method}),
        Object.assign(document.createElement("small"),{textContent:(e.code?tr("Error")+" "+e.code:"OK")+" · "+e.durationMs+" ms"}));
      return row;
    }));
    if(!list.childElementCount)list.append(Object.assign(document.createElement("li"),{textContent:tr("No calls yet")}));
  }
  async function refresh(){
    const ticket=++generation;
    const vm=createClient(VirtualMachines,transport);
    const list=byId("catalog");
    list.replaceChildren();
    status.textContent=tr("Loading profiles…");
    try{
      const {profiles}=await vm.listProfiles({});
      if(ticket!==generation)return;
      for(const p of profiles){
        const row=document.createElement("li");
        for(const [element,text] of [["strong",p.name+" · "+p.serverType],["small",p.location+" · "+p.cores+" vCPU · "+p.memoryGb+" GB RAM · "+p.diskGb+" GB"],["b",p.monthlyPriceEur?p.monthlyPriceEur+" EUR":""]] as const)
          row.append(Object.assign(document.createElement(element),{textContent:text}));
        list.append(row);
      }
      status.textContent="";
    }catch(error){if(ticket===generation)status.textContent=String(error)}
  }
  const target=byId("target") as HTMLSelectElement;
  const copy=byId("copy");
  function choose(){
    ++version;
    const op=operations[method.selectedIndex];
    run.disabled=sample.disabled=!op;
    result.textContent=tr("Run a request to inspect its response.");
    result.removeAttribute("data-error");
    timing.textContent="";
    input.value=op?json(op.sample):"";
    if(!op)return;
    target.hidden=!op.rpc;
    snippet();
  }
  function snippet(){
    const op=operations[method.selectedIndex];
    if(!op)return;
    copy.textContent=tr("Copy code");
    const m=op.rpc;
    const code=m?[
      'import { '+m.parent.name+' } from "@spitzli/'+active.id+'";',
      'import { createClient } from "@connectrpc/connect";',
      'import { createConnectTransport } from "@connectrpc/connect-web";',
      'import { fromJsonString } from "@bufbuild/protobuf";',
      'const transport = createConnectTransport({ baseUrl: "' +baseUrl+'" });',
      'const client = createClient('+m.parent.name+', transport);',
      'const request = '+(m.input.typeName==="spitzli.billing.v1.Request"?'{ inputJson: new TextEncoder().encode('+JSON.stringify(input.value)+') }':'fromJsonString('+m.parent.name+'.method.'+m.localName+'.input, '+JSON.stringify(input.value)+')')+';',
      m.methodKind==="unary"?'const response = await client.'+m.localName+'(request);':'for await (const item of client.'+m.localName+'(request)) console.log(item);',
    ]:[
      'const response = await fetch("'+baseUrl+'/__actions/'+op.name+'", {',
      '  method: "POST", headers: { "Content-Type": "application/json", "X-Sandbox-Action": "invoke" },',
      '  body: '+JSON.stringify(input.value),'});',
    ];
    if(m&&target.selectedIndex===1){
      const client=m.parent.name[0]!.toLowerCase()+m.parent.name.slice(1);
      code.splice(1,2,'import { createClients } from "@spitzli/'+active.id+'/node";');
      code.splice(3,2,'const client = createClients({baseUrl:"'+state.grpc+'"}).'+client+';');
    }
    byId("snippet").textContent=code.join("\n");
  }
  target.onchange=snippet;
  input.oninput=snippet;
  copy.onclick=()=>{
    navigator.clipboard.writeText(byId("snippet").textContent??"").then(()=>{copy.textContent=tr("Copied")}).catch(()=>{
      window.getSelection()?.selectAllChildren(byId("snippet"));
    });
  };
  function decode(m:DescMethod,value:Message){
    if(m.output.typeName==="spitzli.billing.v1.Response"&&"resultJson" in value&&value.resultJson instanceof Uint8Array)
      return JSON.parse(new TextDecoder().decode(value.resultJson)) as unknown;
    return toJson(m.output,value);
  }
  async function invoke(op:Operation){
    const value:unknown=JSON.parse(input.value);
    const m=op.rpc;
    if(!m){
      const res=await fetch(prefix+"/__actions/"+op.name,{method:"POST",headers:{"X-Sandbox-Action":"invoke","Content-Type":"application/json"},body:input.value});
      if(!res.ok&&!res.headers.get("content-type")?.includes("json"))throw Error("HTTP "+res.status);
      const raw=await res.text();
      if(!raw)throw Error("HTTP "+res.status);
      const body=JSON.parse(raw) as unknown;
      if(!res.ok)throw Error(json(body));
      return body;
    }
    const msg=m.input.typeName==="spitzli.billing.v1.Request"?{inputJson:new TextEncoder().encode(json(value))}:fromJsonString(m.input,input.value);
    if(m.methodKind==="unary")return decode(m,(await transport.unary(m as DescMethodUnary,undefined,12000,undefined,msg)).message);
    const stream=await transport.stream(m as DescMethodStreaming,undefined,12000,undefined,(async function*(){yield await Promise.resolve(msg)})());
    const rows:unknown[]=[];
    for await(const row of stream.message)rows.push(decode(m,row));
    return rows;
  }
  async function execute(){
    const op=operations[method.selectedIndex];
    if(!op)return;
    const ticket=++version;
    run.disabled=true;
    const start=performance.now();
    timing.textContent=tr("Running…");
    try{
      const output=await invoke(op);
      if(ticket!==version)return;
      result.textContent=json(output);
      result.removeAttribute("data-error");
      timing.textContent="OK · "+Math.round(performance.now()-start)+" ms";
    }catch(error){
      if(ticket!==version)return;
      result.textContent=String(error);
      result.toggleAttribute("data-error",true);
      timing.textContent=tr("Error");
    }finally{if(ticket===version)run.disabled=false}
  }
  method.onchange=()=>{
    url.searchParams.set("method",method.value);
    history.replaceState(null,"",url);
    choose();
  };
  sample.onclick=choose;
  run.onclick=()=>void execute();
  input.onkeydown=event=>{
    if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)&&!event.repeat){
      event.preventDefault();
      if(!run.disabled)run.click();
    }
  };
  byId("format").onclick=()=>{
    try{
      input.value=json(JSON.parse(input.value));
      snippet();
      input.setCustomValidity("");
    }catch(error){
      input.setCustomValidity(String(error));
      input.reportValidity();
    }
  };
  input.addEventListener("input",()=>input.setCustomValidity(""));
  function show(methodChoice:string,draft:string){
    active=state.entries.find(e=>e.id===state.key)!;
    byId("title").textContent=title(active.id);
    document.title=title(active.id)+" · Spitzli";
    byId("mode").textContent=[state.mode,tr("Local fixtures"),state.scope.kind,state.scope.id].filter(Boolean).join(" · ");
    const metadata=[active.sdk?"@spitzli/"+active.id:tr("Local adapter"),active.tag,active.commit.slice(0,8),
      active.kind==="action"&&active.sdk?tr("Separate contract fixture"):"",active.workflow==="tag-gated"?tr("Existing tag workflow"):""].filter(Boolean);
    byId("meta").textContent=metadata.join(" · ");
    const plan=active.release;
    byId("release").hidden=!active.repo;
    byId("plan").textContent=[
      plan?tr("Local release files prepared")+" · v"+plan.version:tr("No local release plan for this revision"),
      active.workflow==="tag-gated"?tr("Existing tag workflow retained"):tr("Source release via release-please"),
      plan?.lockfileReview?tr("The repository flags its dependency lock for review."):"",
      tr("Publishing is disabled here."),
    ].filter(Boolean).join(" · ");
    byId("origin").textContent=(active.sdk?"Connect  ":"HTTP  ")+baseUrl;
    byId("grpc").textContent=state.grpc?"gRPC  "+state.grpc:"";
    select.replaceChildren(...state.scenarios.map(s=>new Option(s,s)));
    select.value=state.scenario;
    operations=state.actions.map(a=>({...a}));
    const descriptors=services[active.id as keyof typeof services]??[];
    for(const service of descriptors){
      for(const m of service.methods){
        if(state.methods.includes(service.typeName+"/"+m.name))operations.push({rpc:m,name:service.name+"."+m.name,sample:example(m,state.scope.id??"42")});
      }
    }
    const preferred=({hetzner:"listProfiles",stripe:"listProducts",billing:"snapshot",cloudflare:"listRecords",r2:"listBuckets",zitadel:"listOrganizations"} as Record<string,string>)[active.id];
    method.replaceChildren(...operations.map(op=>new Option((op.rpc?"RPC · ":"")+op.name,op.name)));
    const match=operations.find(op=>op.name===(methodChoice||url.searchParams.get("method")))??operations.find(op=>op.rpc?.localName===preferred);
    if(match)method.value=match.name;
    choose();
    if(methodChoice&&methodChoice===method.value){input.value=draft;snippet()}
    calls(state);
    navigation();
    byId("profiles").hidden=state.scope.kind==="account"||active.id!=="hetzner";
  }
  async function render(reset:boolean){
    const current=++epoch;++generation;++version;
    status.textContent=reset?tr("Resetting sandbox…"):"";
    const response=await fetch(prefix+"/__sandbox"+(reset?"?scenario="+encodeURIComponent(select.value):""),reset?{method:"POST",headers:{"X-Sandbox-Action":"reset"}}:{});
    if(!response.ok)throw Error(tr("Unable to load sandbox"));
    const next=await response.json() as State;
    if(current!==epoch||disposed)return;
    state=next;
    status.textContent="";
    if(draft){
      search.value=draft.search;
      target.value=draft.target;
      show(draft.method,draft.input);
      (byId("example") as HTMLDetailsElement).open=draft.expanded;
      if(draft.focus)input.focus({preventScroll:true});
      const top=draft.scroll;
      requestAnimationFrame(()=>window.scrollTo(0,top));
      draft=undefined;
    }else show(method.value,input.value);
    if(!byId("profiles").hidden)await refresh();
  }
  const button=form.querySelector("button")!;
  function reload(reset:boolean){
    button.disabled=select.disabled=refreshButton.disabled=run.disabled=method.disabled=sample.disabled=true;
    render(reset).catch((error:unknown)=>{
      status.textContent=String(error);
      if(!state){
        byId("options").hidden=byId("workbench-panel").hidden=search.disabled=true;
        status.append(" ", Object.assign(document.createElement("a"),{href:"/",textContent:tr("Back to plugins")}));
      }
    }).finally(()=>{
      if(!state)return;
      button.disabled=select.disabled=refreshButton.disabled=method.disabled=false;
      run.disabled=sample.disabled=!operations.length;
    });
  }
  form.onsubmit=event=>{event.preventDefault();reload(true)};
  refreshButton.onclick=()=>void refresh();
  live(prefix,()=>{
    return {method:method.value,input:input.value,target:target.value,search:search.value,
      focus:document.activeElement===input,expanded:(byId("example") as HTMLDetailsElement).open,scroll:window.scrollY};
  },()=>{disposed=true;++epoch;++version;++generation},()=>reload(false),{
    ready:tr("Watching for changes"),building:tr("Building changes…"),
    error:tr("Build failed. Previous version active. Check the terminal."),offline:tr("Reconnecting…"),
  });
  reload(false);
  async function poll(){
    if(disposed)return;
    const current=epoch;
    if(state&&!document.hidden&&!button.disabled){
      try{
        const response=await fetch(prefix+"/__sandbox?events=1");
        if(!response.ok)throw Error();
        const data=await response.json() as State;
        if(epoch===current)calls(data);
      }catch{
        if(epoch===current)byId("calls").replaceChildren(Object.assign(document.createElement("li"),{textContent:tr("Unable to load sandbox")}));
        setTimeout(()=>void poll(),10000);
        return;
      }
    }
    setTimeout(()=>void poll(),1500);
  }
  setTimeout(()=>void poll(),1500);
}

if(!new URL(import.meta.url).searchParams.has("hmr"))mount();
