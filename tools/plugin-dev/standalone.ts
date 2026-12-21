import { Code, ConnectError } from "@connectrpc/connect";

// Local projections of the public v2 manifests. Only synthetic identifiers are
// returned for sensitive actions. Never keep relay keys, mail bodies or env values.
type Input = Record<string, unknown>;
type Action = { sample: Input; run: (input: Input) => unknown };
type Page = { actions: Record<string, Action> };
type Register = (name:string, sample:Input, write:boolean, run:Action["run"], optional?:string[])=>void;
const resource = (n:number) => "00000000-0000-4000-8000-" + String(n).padStart(12,"0");
const target = {resource_id:resource(1)};
const domain = "demo.example.invalid";
const local = /^[a-z0-9][a-z0-9.-]*\.example\.invalid$/;
const demo = "https://example.invalid/";
function valid(ok:unknown): asserts ok {
  if (!ok) throw new ConnectError("Invalid fixture input.",Code.InvalidArgument);
}
function requireState(ok:unknown): asserts ok {
  if (!ok) throw new ConnectError("Operation unavailable in the current state.",Code.FailedPrecondition);
}
function text(value:unknown,max=128): string {
  valid(typeof value==="string" && value.length && value.length<=max && !/\p{Cc}/u.test(value));
  return value;
}
function integer(value: unknown, min:number, max=Number.MAX_SAFE_INTEGER): number {
  valid(typeof value==="number" && Number.isSafeInteger(value) && value>=min && value<=max);
  return value;
}
function get<T>(store:Map<string,T>,id:unknown): T {
  const item=store.get(text(id));
  if (!item) throw new ConnectError("Resource not found in this sandbox.",Code.NotFound);
  return item;
}

export function localPage(id:string,scenario:string):Page|undefined {
  const actions:Record<string,Action>=Object.create(null) as Record<string,Action>;
  const add:Register=(name,sample,write,run,optional=[])=>{
    actions[name]={sample,run(input) {
      if (scenario==="read-only" && write) throw new ConnectError("Read-only sandbox.",Code.PermissionDenied);
      valid(input && typeof input==="object" && !Array.isArray(input));
      valid(Object.keys(input).every(k=>Object.hasOwn(sample,k)||optional.includes(k)));
      for(const field of Object.keys(sample)) valid(Object.hasOwn(input,field)||optional.includes(field));
      return structuredClone(run(input));
    }};
  };
  const seeded=scenario!=="empty" && scenario!=="unconfigured";
  switch(id) {
    case "hosting": hosting(add,seeded); break;
    case "mail": mail(add,seeded); break;
    case "neon": case "postgres": databases(id,add,seeded); break;
    case "object-storage": storage(add,seeded); break;
    default: return;
  }
  return {actions};
}

function hosting(add:Register,seeded:boolean) {
  const image="registry.example.invalid/demo:v1";
  function deploy(i:Input) {
    const ref=text(i.image,512);
    valid(/^registry\.example\.invalid\/[a-zA-Z0-9./:_-]+$/.test(ref));
    return {image:ref,port:integer(i.port,1,65535)};
  }
  const create=(i:Input)=>({resource_id:crypto.randomUUID() as string,name:text(i.name,63),...deploy(i),
    running:true,generation:1,memory_mb:256,env_keys:[] as string[],domains:[] as string[]});
  const apps=new Map<string,ReturnType<typeof create>>();
  const sample={name:"demo",image,port:8080};
  if (seeded) apps.set(target.resource_id,{...create(sample),...target});
  add("apps.create",sample,true,i=>{
    const app=create(i);
    apps.set(app.resource_id,app);
    return app;
  });
  const app=(i:Input)=>get(apps,i.resource_id);
  add("apps.view",target,false,app);
  // The manifest deliberately classifies log access as a write.
  add("apps.logs",target,true,i=>({lines:[app(i).running?"Demo container ready.":"Demo container stopped."]}));
  add("apps.deploy",{...target,image:"registry.example.invalid/demo:v2",port:8080},true,i=>{
    const a=app(i);
    return Object.assign(a,deploy(i),{running:true,generation:a.generation+1});
  });
  add("apps.env",{...target,env:"MODE=sandbox"},true,i=>{
    valid(typeof i.env==="string" && i.env.length<=30000);
    const keys=i.env.split(/\r?\n/).filter(Boolean).map(line=>{
      const key=line.split("=",1)[0]!;
      valid(line.includes("=") && /^[A-Z_][A-Z_0-9]*$/i.test(key));
      return key;
    });
    return Object.assign(app(i),{env_keys:keys});
  });
  add("apps.power",{...target,action:"stop"},true,i=>{
    valid(["start","stop","restart"].includes(text(i.action)));
    return Object.assign(app(i),{running:i.action!=="stop"});
  });
  add("apps.resize",{...target,memory_mb:512},true,i=>{
    const memory_mb=integer(i.memory_mb,128,2048);
    valid([128,256,512,1024,2048].includes(memory_mb));
    return Object.assign(app(i),{memory_mb});
  });
  add("apps.domains",{...target,domains:domain},true,i=>{
    valid(typeof i.domains==="string" && i.domains.length<=2600);
    const domains=i.domains.split(/[\s,]+/).filter(Boolean);
    valid(domains.every(d=>local.test(d)));
    return Object.assign(app(i),{domains});
  });
  add("apps.delete",target,true,i=>({deleted:apps.delete(app(i).resource_id)}));
}

function databases(id:"postgres"|"neon",add:Register,seeded:boolean) {
  const external=id==="neon";
  const location={neon_project_id:"demo-eu",branch_id:"br-demo",database_name:"demo",role_name:"demo",endpoint_id:"ep-demo"};
  const branch={...location,region:"aws-eu-central-1"};
  type Db={resource_id:string;name:string;kind:string;version?:string;generation:number};
  const dbs=new Map<string,Db>();
  const dedicated={resource_id:resource(2)};
  if(seeded) {
    dbs.set(target.resource_id,{...target,name:"demo",kind:external?"attachment":"shared",generation:1,...(external?location:{})});
    if(!external)dbs.set(dedicated.resource_id,{...dedicated,name:"server",kind:"dedicated",version:"18",generation:1});
  }
  const lookup=(i:Input)=>get(dbs,i.resource_id);
  const remove=(kind:string)=>(i:Input)=>{
    const db=lookup(i);
    requireState(db.kind===kind);
    dbs.delete(db.resource_id);
    return {resource_id:db.resource_id,status:external?"detached":"deleted"};
  };
  const create=(i:Input,kind:string,fields:Input={})=>{
    const db={resource_id:crypto.randomUUID(),kind,name:text(i.name,external?80:63),generation:1,...fields};
    dbs.set(db.resource_id,db);
    return db;
  };
  add("databases.view",target,false,lookup);
  add("databases.credentials",target,true,i=>{
    const db=lookup(i);
    valid(i.pooled===undefined||typeof i.pooled==="boolean");
    return {resource_id:db.resource_id,host:"database.example.invalid",port:5432,pooled:external&&i.pooled!==false,
      generation:db.generation,simulated:true};
  },external?["pooled"]:[]);
  if(external) {
    add("databases.discover",{},false,i=>{
      if(i.cursor!==undefined)text(i.cursor,512);
      const match=!i.cursor && (!i.neon_project_id||i.neon_project_id===branch.neon_project_id) && (!i.branch_id||i.branch_id===branch.branch_id);
      return {projects:match?[branch]:[]};
    },["neon_project_id","branch_id","cursor"]);
    add("databases.attach",{...location,name:"demo"},true,i=>{
      valid(Object.entries(location).every(([k,v])=>v===i[k]));
      return create(i,"attachment",location);
    });
    add("databases.branches",target,false,i=>({resource_id:lookup(i).resource_id,branches:[branch]}));
    add("databases.detach",target,true,remove("attachment"));
  } else {
    add("databases.create",{name:"demo"},true,i=>create(i,"shared"));
    add("instances.create",{name:"server",version:"18"},true,i=>{
      valid(i.version==="17"||i.version==="18");
      return create(i,"dedicated",{version:i.version});
    });
    add("databases.rotate",target,true,i=>({generation:++lookup(i).generation}));
    add("databases.delete",target,true,remove("shared"));
    add("instances.delete",dedicated,true,remove("dedicated"));
  }
}

function mail(add:Register,seeded:boolean) {
  type Domain={resource_id:string;domain:string;verified:boolean};
  type Mailbox={resource_id:string;domain_id:string;address:string;generation:number};
  type Item={id:string;resource_id:string;status:"queued"|"canceled";recipients:number};
  const domains=new Map<string,Domain>(), boxes=new Map<string,Mailbox>(), outbox=new Map<string,Item>();
  const relays=new Map<string,{resource_id:string;connected:true}>();
  const mailbox={resource_id:resource(2)}, relay={resource_id:resource(3)};
  let incoming=seeded;
  let serial=1;
  if(seeded) {
    domains.set(target.resource_id,{...target,domain,verified:true});
    boxes.set(mailbox.resource_id,{...mailbox,domain_id:target.resource_id,address:"demo@"+domain,generation:1});
    relays.set(relay.resource_id,{...relay,connected:true});
    outbox.set("1",{...target,id:"1",status:"queued",recipients:1});
  }
  const lookup=(i:Input)=>get(domains,i.resource_id);
  const box=(i:Input)=>get(boxes,i.resource_id);
  const message=(i:Input)=>{
    const item=get(outbox,i.id);
    requireState(item.resource_id===lookup(i).resource_id);
    return item;
  };
  add("domains.create",{domain:"new.example.invalid"},true,i=>{
    const d={domain:text(i.domain,253),resource_id:crypto.randomUUID(),verified:false};
    valid(local.test(d.domain));
    requireState(![...domains.values()].some(entry=>entry.domain===d.domain));
    domains.set(d.resource_id,d);
    return d;
  });
  add("domains.view",target,false,i=>({...lookup(i),incoming}));
  add("domains.verify",target,true,i=>Object.assign(lookup(i),{verified:true}));
  add("domains.delete",target,true,i=>{
    const d=lookup(i);
    requireState(![...boxes.values()].some(b=>b.domain_id===d.resource_id));
    return {deleted:domains.delete(d.resource_id)};
  });
  add("mail.send",{...target,from:"demo",to:"demo@example.invalid",subject:"Example",text:"Local fixture"},true,i=>{
    const d=lookup(i);
    requireState(d.verified);
    text(i.from,64); text(i.subject,200);
    valid(typeof i.text==="string" && i.text.length>0 && i.text.length<=30000);
    if(i.from_name!==undefined)valid(typeof i.from_name==="string" && i.from_name.length<=80);
    const recipients=text(i.to,2000).split(",").map(s=>s.trim());
    valid(recipients.every(address=>/^[^@\s]+@(?:[a-z0-9.-]+\.)?example\.invalid$/.test(address)));
    const item:Item={resource_id:d.resource_id,id:String(++serial),recipients:recipients.length,status:"queued"};
    outbox.set(item.id,item);
    return item;
  },["from_name"]);
  add("mail.status",{...target,id:"1"},false,message);
  add("mail.cancel",{...target,id:"1"},true,i=>Object.assign(message(i),{status:"canceled"}));
  add("mail.history",target,false,i=>{
    const d=lookup(i);
    return {items:[...outbox.values()].filter(item=>item.resource_id===d.resource_id)};
  });
  const demoRelay={consumer_key:"demo-key",consumer_secret:"demo-only"};
  add("relay.connect",demoRelay,true,i=>{
    valid(i.consumer_key===demoRelay.consumer_key && i.consumer_secret===demoRelay.consumer_secret);
    const record={resource_id:crypto.randomUUID(),connected:true as const};
    relays.set(record.resource_id,record);
    return record;
  });
  add("relay.view",relay,false,i=>get(relays,i.resource_id));
  add("relay.delete",relay,true,i=>({deleted:relays.delete(get(relays,i.resource_id).resource_id)}));
  add("mailboxes.create",{domain_id:target.resource_id,local_part:"support"},true,i=>{
    const d=get(domains,i.domain_id);
    requireState(d.verified);
    const part=text(i.local_part,64);
    valid(/^[a-zA-Z0-9_.-]+$/.test(part));
    if(i.name!==undefined)valid(typeof i.name==="string" && i.name.length<=80);
    const b={resource_id:crypto.randomUUID(),domain_id:d.resource_id,address:part+"@"+d.domain,generation:1};
    requireState(![...boxes.values()].some(current=>current.address===b.address));
    incoming=true;
    boxes.set(b.resource_id,b);
    return b;
  },["name"]);
  add("mailboxes.view",mailbox,false,i=>({...box(i),incoming}));
  add("mailboxes.credentials",mailbox,true,i=>({...box(i),host:"mail.example.invalid",simulated:true}));
  add("mailboxes.rotate",mailbox,true,i=>({generation:++box(i).generation}));
  add("mailboxes.delete",mailbox,true,i=>({deleted:boxes.delete(box(i).resource_id)}));
  for (const action of ["activate","deactivate"]) {
    add("incoming."+action,target,true,i=>{
      requireState(lookup(i).verified);
      incoming=action==="activate";
      return {incoming,scope:"customer"};
    });
  }
}

function storage(add:Register,seeded:boolean) {
  type Bucket={resource_id:string;name:string;environment:string;revision:number;active:boolean;
    versioning:boolean;policy:Input;access_key?:string};
  type ObjectInfo={key:string;exact_bytes:number;filename:string;content_type:string;
    expected_sha256:string;version_id:string;if_match:string};
  const buckets=new Map<string,Bucket>(),objects=new Map<string,Map<string,ObjectInfo>>();
  const receipts=new Map<string,{signature:string;result:unknown}>();
  const sample={name:"demo",environment:"development"};
  const file={key:"example.txt",exact_bytes:4,filename:"example.txt",content_type:"text/plain",
    expected_sha256:"a".repeat(64)};
  const version={version_id:"demo-v1",if_match:'"demo-v1"'};
  const access={access_key:"fixture-1"};
  if(seeded) {
    buckets.set(target.resource_id,{...target,...sample,...access,revision:1,active:true,versioning:false,policy:{}});
    objects.set(target.resource_id,new Map([[file.key,{...file,...version}]]));
  }
  const bucket=(i:Input)=>get(buckets,i.resource_id);
  const items=(b:Bucket)=>get(objects,b.resource_id);
  const view=(b:Bucket)=>({...b,object_count:items(b).size,bytes:[...items(b).values()].reduce((v,f)=>v+f.exact_bytes,0)});
  const policy=(i:Input)=>{
    valid(i.policy && typeof i.policy==="object" && !Array.isArray(i.policy));
    for (const [k,v] of Object.entries(i.policy)) {
      valid(["expire_current_days","expire_noncurrent_days","abort_multipart_days"].includes(k));
      integer(v,1,36500);
    }
    return structuredClone(i.policy) as Input;
  };
  function once(i:Input,name:string,apply:()=>unknown) {
    const key=text(i.request_id);
    const signature=name+JSON.stringify(i);
    const prior=receipts.get(key);
    if(prior) {
      if(prior.signature!==signature)throw new ConnectError("Request ID reused.",Code.AlreadyExists);
      return prior.result;
    }
    const result=structuredClone(apply());
    receipts.set(key,{signature,result});
    return result;
  }
  function change(name:string,extra:Input,update:(b:Bucket,i:Input)=>void) {
    add(name,{...target,request_id:"demo-"+name,revision:1,...extra},true,i=>once(i,name,()=>{
      const b=bucket(i);
      if (integer(i.revision,0)!==b.revision)throw new ConnectError("Bucket revision changed.",Code.Aborted);
      update(b,i);
      b.revision++;
      return buckets.has(b.resource_id)?view(b):{deleted:true,resource_id:b.resource_id};
    }));
  }
  add("buckets.create",{...sample,request_id:"demo-create"},true,i=>once(i,"create",()=>{
    const b={resource_id:crypto.randomUUID(),name:text(i.name,63),environment:text(i.environment,63),
      revision:1,active:true,versioning:false,policy:{}};
    buckets.set(b.resource_id,b);
    objects.set(b.resource_id,new Map());
    return view(b);
  }));
  add("buckets.view",target,false,i=>view(bucket(i)));
  change("buckets.deactivate",{},b=>{b.active=false});
  change("buckets.reactivate",{},b=>{b.active=true});
  change("buckets.reconcile",{},()=>{});
  change("usage.inventory",{},()=>{});
  change("versioning.set",{enabled:true},(b,i)=>{valid(typeof i.enabled==="boolean");b.versioning=i.enabled});
  const retention={policy:{expire_current_days:30}};
  add("lifecycle.preview",{...target,...retention},false,i=>({current:bucket(i).policy,proposed:policy(i)}));
  change("lifecycle.set",retention,(b,i)=>{b.policy=policy(i)});
  change("credentials.create",{},b=>{requireState(b.active&&!b.access_key);b.access_key="fixture-"+(b.revision+1)});
  change("credentials.rotate",{},b=>{requireState(b.active&&b.access_key);b.access_key="fixture-"+(b.revision+1)});
  change("credentials.revoke",access,(b,i)=>{requireState(b.access_key && b.access_key===i.access_key);delete b.access_key});
  add("credentials.reveal",{...target,...access},true,i=>{
    const b=bucket(i);
    requireState(b.active && b.access_key && b.access_key===i.access_key);
    return {access_key:b.access_key,simulated:true};
  });
  change("buckets.purge",{confirm:sample.name},(b,i)=>{requireState(i.confirm===b.name);items(b).clear()});
  change("buckets.delete",{confirm:sample.name},(b,i)=>{
    requireState(i.confirm===b.name&&!items(b).size);
    buckets.delete(b.resource_id);
    objects.delete(b.resource_id);
  });
  const transfer={...target,...file,expires_at:Math.floor(Date.now()/1000)+300};
  function validateTransfer(i:Input) {
    const b=bucket(i);
    requireState(b.active);
    const key=text(i.key,512),filename=text(i.filename,160),content_type=text(i.content_type);
    const exact_bytes=integer(i.exact_bytes,0,536870912);
    valid(["application/octet-stream","application/pdf","application/zip","application/gzip","text/plain","text/csv"].includes(content_type));
    valid(integer(i.expires_at,1)>Math.floor(Date.now()/1000));
    return {b,key,exact_bytes,filename,content_type};
  }
  add("objects.upload",transfer,true,i=>{
    const {b,...metadata}=validateTransfer(i);
    const expected_sha256=text(i.expected_sha256,64);
    valid(/^[a-f0-9]{64}$/.test(expected_sha256));
    const version_id=crypto.randomUUID();
    const row={...metadata,expected_sha256,version_id,if_match:'"'+version_id+'"'};
    items(b).set(row.key,row);
    return {...row,url:demo+"upload/"+version_id,simulated:true};
  });
  add("objects.observe",{...target,key:file.key},false,i=>get(items(bucket(i)),i.key));
  add("objects.download",{...transfer,...version},false,i=>{
    const {b,key,exact_bytes,content_type,filename}=validateTransfer(i);
    const row=get(items(b),key);
    requireState(row.version_id===i.version_id && row.if_match===i.if_match && exact_bytes===row.exact_bytes &&
      content_type===row.content_type && filename===row.filename &&
      (i.expected_sha256===undefined||i.expected_sha256===row.expected_sha256));
    return {url:demo+"download/"+row.version_id,simulated:true};
  },["expected_sha256"]);
}
