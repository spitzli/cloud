import {Code, ConnectError} from "@connectrpc/connect";

// Dev-only action adapters for standalone Webdock manifests and the UI-only
// checklist. Build a fresh instance per sandbox group, including on reset.
type Input = Record<string, unknown>;
type Action = {sample: Input; run: (input: Input) => unknown};
type Page = {actions: Record<string, Action>};

function requireInput(valid: unknown): asserts valid {
  if (!valid) throw new ConnectError("Invalid fixture input",Code.InvalidArgument);
}
function object(value: unknown, fields: string[]): asserts value is Input {
  requireInput(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)));
}
function text(value: unknown, max: number, min=1): asserts value is string {
  requireInput(typeof value === "string" && Array.from(value).length >= min &&
    Array.from(value).length <= max && !/\p{Cc}/u.test(value));
}
function integer(value: unknown, max: number, min=0): asserts value is number {
  requireInput(typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max);
}
function uuid(id: unknown): asserts id is string {
  requireInput(typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id));
}
function lookup<T>(records: Map<string,T>, id: unknown): T {
  uuid(id);
  const item = records.get(id);
  if (!item) throw new ConnectError("Resource unavailable in this sandbox",Code.NotFound);
  return item;
}

// Mirror archives/src/diagnostics.rs. The simulator never stores raw diagnostics.
function diagnostics(value: unknown) {
  object(value,["version","state","builds","checks"]);
  requireInput(value.version===1 && value.state==="finished" && Array.isArray(value.builds) &&
    value.builds.length<=100 && Array.isArray(value.checks) && value.checks.length<=32);
  for(const build of value.builds) {
    object(build,["id","outcome","duration_ms","output_bytes"]);
    text(build.id,19);
    text(build.outcome,16);
    requireInput(/^[1-9][0-9]*$/.test(build.id) && ["succeeded","failed","cancelled"].includes(build.outcome));
    integer(build.duration_ms,86_400_000);
    integer(build.output_bytes,64*1024**3);
  }
  for(const check of value.checks) {
    object(check,["component","outcome","duration_ms"]);
    text(check.component,16);
    text(check.outcome,16);
    requireInput(["storage","database","runtime","gateway"].includes(check.component));
    requireInput(["healthy","unavailable","denied","integrity"].includes(check.outcome));
    integer(check.duration_ms,86_400_000);
  }
}

const sampleID = "00000000-0000-4000-8000-000000000042";
const clock = () => Math.floor(Date.now()/1000);
const names = {diagnostics:"Structured diagnostics", postgres:"PostgreSQL export", project:"Project source archive",
  report:"Project inventory report", buildlog:"Stored completed build log"};
type Archive = {id:string; kind:keyof typeof names; expires_at:number; source_id?:string; jobID?:string};

export function localPage(id: string, scenario: string): Page | undefined {
  const empty = scenario==="empty";
  const actions:Record<string,Action> = Object.create(null) as Record<string,Action>;
  function register(name:string, sample:Input, write:boolean, run:Action["run"], fields=Object.keys(sample)) {
    actions[name] = {sample,run(input) {
      if (scenario==="offline") throw new ConnectError("Offline",Code.Unavailable);
      if (scenario==="permission-denied" || (write && scenario==="read-only")) throw new ConnectError("Permission denied",Code.PermissionDenied);
      if (scenario==="rate-limited") throw new ConnectError("Rate limited",Code.ResourceExhausted);
      object(input,fields);
      return run(input);
    }};
  }

  if(id==="echo-demo") {
    const notes = new Map<string,string>();
    if (!empty) notes.set(sampleID,"Example note");
    const target = {resource_id:sampleID};
    register("demo.echo",{message:"Hello sandbox"},false,({message=""})=>{
      text(message,200,0);
      return {message,projectID:"42"};
    });
    register("demo.operator",{},false,()=>({version:2,title:"Echo demo",blocks:[
      {kind:"status",label:"Runtime",state:"healthy",text:"Answering in this project"},
    ]}));
    register("notes.create",{name:"Deployment notes"},true,({name})=>{
      text(name,80);
      const id = crypto.randomUUID();
      notes.set(id,name);
      target.resource_id=id;
      return {resource:{id,name}};
    });
    register("notes.view",target,false,({resource_id})=>{
      lookup(notes,resource_id);
      return {version:2,title:"Note",blocks:[
        {kind:"status",label:"State",state:"healthy",text:"Ready"},
        {kind:"reveal",label:"Access code",action:"notes.secret"},
        {kind:"actions",actions:[{id:"notes.delete",label:"Delete note",destructive:true}]},
      ]};
    });
    register("notes.secret",target,false,({resource_id})=>{
      uuid(resource_id);
      lookup(notes,resource_id);
      return {value:"echo:"+resource_id};
    });
    register("notes.delete",target,true,({resource_id})=>{
      uuid(resource_id);
      lookup(notes,resource_id);
      notes.delete(resource_id);
      return {};
    });
  } else if(id==="archives") {
    const sources = ["report","postgres","project","buildlog"].map((kind,i)=>({id:String(42+i),kind,state:"ready"}));
    const target = {resource_id:sampleID};
    const archives = new Map<string,Archive>();
    const requests = new Map<string,string>();
    if (!empty) archives.set(sampleID,{id:sampleID,kind:"report",source_id:"42",expires_at:clock()+3600,jobID:crypto.randomUUID()});
    const active = (resource:unknown) => {
      const row = lookup(archives,resource);
      if (row.expires_at <= clock()) throw new ConnectError("Export expired",Code.FailedPrecondition);
      return row;
    };
    register("archives.sources",{},false,()=>({sources:sources.map(row=>({...row})),maxBytes:33554432,
      maxRetentionSeconds:86400,pgSourceRequiresReadonlyRole:true}));
    register("archives.create",{request_id:crypto.randomUUID(),kind:"report",source_id:"42",retention_seconds:3600},true,input=>{
      const {request_id,kind,source_id,retention_seconds}=input;
      uuid(request_id);
      integer(retention_seconds,86400,1);
      requireInput(typeof kind==="string" && Object.hasOwn(names,kind));
      if (kind==="diagnostics") {
        requireInput(source_id===undefined);
        diagnostics(input.diagnostics);
      } else {
        requireInput(input.diagnostics===undefined && sources.some(row=>row.kind===kind && row.id===source_id));
      }
      const signature=JSON.stringify([kind,source_id,retention_seconds,input.diagnostics]);
      const prior=requests.get(request_id);
      if ((prior && prior!==signature) || (!prior && archives.has(request_id))) throw new ConnectError("Archive request ID conflict",Code.AlreadyExists);
      const id=request_id;
      if (prior) lookup(archives,id);
      else {
        archives.set(id,{id,kind:kind as Archive["kind"],source_id:source_id as string|undefined,expires_at:clock()+retention_seconds});
        requests.set(request_id,signature);
      }
      target.resource_id=id;
      return {resource:{id,name:names[kind as Archive["kind"]]}};
    },["request_id","kind","source_id","retention_seconds","diagnostics"]);
    register("archives.generate",target,true,({resource_id})=>{
      const row=active(resource_id);
      row.jobID ??= crypto.randomUUID();
      return {id:row.jobID,state:"completed"};
    });
    register("archives.status",target,false,({resource_id})=>{
      const {expires_at,kind,source_id,jobID}=lookup(archives,resource_id);
      return {state:expires_at<=clock()?"expired":jobID?"ready":"pending",expires_at,kind,
        source:source_id?{version:1,kind,id:source_id,binding:"fixture",commit:null}:null,
        bytes:jobID?1024:null,sha256:null,failure:null,jobID:jobID??null,
        ...(jobID?{job:{id:jobID,name:"archives.produce",state:"completed",attempts:1}}:{})};
    });
    register("archives.download",target,false,({resource_id})=>{
      const row=active(resource_id);
      if (!row.jobID) throw new ConnectError("Export job has not completed",Code.FailedPrecondition);
      // A descriptor for UI previews only. No file or provider URL is issued.
      return {version:1,id:row.id,path:"/__sandbox/archives/"+row.id,method:"GET",exactBytes:1024,
        expiresAt:Math.min(row.expires_at,clock()+240),attachment:{filename:"example.gz",contentType:"application/gzip"}};
    });
    register("archives.delete",target,true,({resource_id})=>{
      const row=lookup(archives,resource_id);
      archives.delete(row.id);
      return {};
    });
  } else if(id==="release-checklist") {
    // These are preview controls for the UI-only page, not RPCs.
    const steps=["Check the deployment configuration","Review the latest build","Confirm the app is reachable"];
    const checked=new Set<number>();
    const view=()=>({steps:steps.map((label,i)=>({label,checked:checked.has(i)})),completed:checked.size,total:steps.length});
    register("checklist.view",{},false,view);
    register("checklist.toggle",{index:0,checked:true},true,input=>{
      integer(input.index,steps.length-1);
      requireInput(typeof input.checked==="boolean");
      if (input.checked) checked.add(input.index);
      else checked.delete(input.index);
      return view();
    });
    register("checklist.reset",{},true,()=>{checked.clear();return view()});
  } else if(id==="lumaserv-compute") {
    const servers=empty?[]:[{id:sampleID,name:"web-01",state:"ONLINE"},{id:"00000000-0000-4000-8000-000000000043",name:"worker-01",state:"OFFLINE"}];
    const list=({page=1}:Input)=>{
      integer(page,10000,1);
      return {servers:page===1?servers.map(row=>({...row})):[],page,pageSize:50};
    };
    register("servers.list",{page:1},false,list);
    register("servers.get",{server:sampleID},false,({server})=>{
      uuid(server);
      const row=servers.find(s=>s.id===server);
      requireInput(row);
      return {server:{...row},online:row.state==="ONLINE"};
    });
    register("servers.panel",{page:1},false,input=>({version:2,title:"Cloud servers",blocks:[
      {kind:"table",title:"Servers",columns:[{key:"name",label:"Name"},{key:"state",label:"State"},{key:"id",label:"ID"}],rows:list(input).servers},
      {kind:"form",title:"Page",fields:[{name:"page",label:"Page",type:"number",required:true}],action:{id:"servers.panel",label:"Load page"}},
      {kind:"actions",actions:[{id:"servers.panel",label:"Refresh"}]},
    ]}));
  } else if(id==="github-repository") {
    const repo={installationID:"10001",repositoryID:"9007199254740993"};
    const sha="a".repeat(40);
    function check(input:Input){
      requireInput(!empty && input.installationID===repo.installationID && input.repositoryID===repo.repositoryID);
    }
    register("repository.resolve",{...repo,reference:"main"},false,input=>{
      check(input);
      requireInput(input.reference==="main" || input.reference==="refs/heads/main" || input.reference===sha);
      return {repositoryID:repo.repositoryID,sha};
    });
    register("repository.archive",{...repo,commit:sha},false,input=>{
      check(input);
      requireInput(input.commit===sha);
      return {commit:sha,filename:"example.tar.gz",contentType:"application/gzip",bytes:1024,simulated:true};
    });
  } else if(id==="mail-relay") {
    // Model only the worker's receipt. Never accept a lease, address, headers or MIME.
    register("Describe",{},false,()=>({pluginId:"mail-relay",version:"0.1.0",generation:"1",protocol:"webdock.mail.v1",protocolVersion:1,descriptorSha256:"a".repeat(64)}));
    const seen=new Set<string>();
    register("Submit",{attempt:"fixture-1"},true,({attempt})=>{
      requireInput(typeof attempt==="string" && /^fixture-[0-9]{1,6}$/.test(attempt));
      if (seen.has(attempt)) throw new ConnectError("Attempt already submitted",Code.AlreadyExists);
      seen.add(attempt);
      return {providerId:String(1000+seen.size),state:"ACCEPTED",simulated:true};
    });
  } else return;
  return {actions};
}
