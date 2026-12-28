import { expect, test } from "bun:test";
import { localPage } from "./standalone.js";

type Result=Record<string,unknown>;
function fixture(id:string,scenario="populated") {
  const {actions}=localPage(id,scenario)!;
  return (key:string,input:Result={})=>{
    const action=actions[key]!;
    return action.run({...action.sample,...input}) as Result;
  };
}

test("all five manifests deny writes in read-only mode, including log and credential access",()=>{
  const counts={hosting:9,mail:18,"object-storage":18,neon:6,postgres:7};
  const reads=new Set(["apps.view","domains.view","mail.status","mail.history","relay.view","mailboxes.view",
    "buckets.view","lifecycle.preview","objects.download","objects.observe","databases.discover","databases.view","databases.branches"]);
  for(const [id,count] of Object.entries(counts)) {
    const {actions}=localPage(id,"read-only")!;
    expect(Object.keys(actions)).toHaveLength(count);
    expect(Object.hasOwn(actions,"constructor")).toBeFalse();
    for(const [name,action] of Object.entries(actions)) {
      if(reads.has(name)) expect(action.run(action.sample)).toBeDefined();
      else expect(()=>action.run(action.sample)).toThrow("Read-only");
    }
  }
  expect(localPage("unknown","empty")).toBeUndefined();
});

test("hosting simulates deployment, power, redacted environment, domains and independent instances",()=>{
  const run=fixture("hosting");
  expect(run("apps.deploy")).toMatchObject({generation:2});
  expect(run("apps.resize")).toMatchObject({memory_mb:512});
  expect(run("apps.env",{env:"KEY=ignored-value"})).toMatchObject({env_keys:["KEY"]});
  expect(JSON.stringify(run("apps.view"))).not.toContain("ignored-value");
  expect(run("apps.domains")).toMatchObject({domains:["demo.example.invalid"]});
  expect(run("apps.power")).toMatchObject({running:false});
  expect(run("apps.logs")).toMatchObject({lines:["Demo container stopped."]});
  expect(()=>run("apps.resize",{memory_mb:300})).toThrow();
  expect(()=>run("apps.deploy",{image:"example.com/demo:v1"})).toThrow();
  run("apps.delete");
  expect(()=>run("apps.view")).toThrow("not found");
  const {resource_id}=run("apps.create");
  expect(run("apps.view",{resource_id})).toMatchObject({generation:1});
  expect(()=>fixture("hosting")("apps.view",{resource_id})).toThrow();
});

test("mail queue stays local, validates domains and retains mailboxes on customer-level suspension",()=>{
  const run=fixture("mail","empty");
  const {resource_id}=run("domains.create");
  expect(()=>run("mail.send",{resource_id})).toThrow();
  run("domains.verify",{resource_id});
  expect(()=>run("mail.send",{resource_id,to:"external@example.org"})).toThrow();
  const {id}=run("mail.send",{resource_id,text:"discard-message"});
  expect(run("mail.status",{resource_id,id})).toMatchObject({status:"queued"});
  run("mail.cancel",{resource_id,id});
  const history=run("mail.history",{resource_id});
  expect(JSON.stringify(history)).not.toContain("discard-message");
  expect(run("mail.status",{resource_id,id})).toMatchObject({status:"canceled"});
  const box=run("mailboxes.create",{domain_id:resource_id});
  const ref={resource_id:box.resource_id};
  expect(run("domains.view",{resource_id})).toMatchObject({incoming:true});
  run("incoming.deactivate",{resource_id});
  expect(run("mailboxes.view",ref)).toMatchObject({incoming:false});
  run("incoming.activate",{resource_id});
  run("mailboxes.rotate",ref);
  expect(run("mailboxes.credentials",ref)).toMatchObject({generation:2,simulated:true});
  expect(()=>run("domains.delete",{resource_id})).toThrow();
  run("mailboxes.delete",ref);
  run("domains.delete",{resource_id});
  expect(()=>run("relay.connect",{consumer_secret:"not-demo"})).toThrow();
  const relay={resource_id:run("relay.connect").resource_id};
  expect(run("relay.view",relay)).not.toHaveProperty("consumer_secret");
  run("relay.delete",relay);
});

test("Neon detach preserves discovery, PostgreSQL distinguishes shared and dedicated resources",()=>{
  const neon=fixture("neon","empty");
  const before=neon("databases.discover");
  const {resource_id}=neon("databases.attach");
  expect(neon("databases.credentials",{resource_id,pooled:false})).toMatchObject({pooled:false});
  expect(neon("databases.branches",{resource_id}).branches).toHaveLength(1);
  neon("databases.detach",{resource_id});
  expect(()=>neon("databases.view",{resource_id})).toThrow();
  expect(neon("databases.discover")).toEqual(before);
  const pg=fixture("postgres","empty");
  const db=pg("databases.create");
  expect(pg("databases.rotate",{resource_id:db.resource_id})).toEqual({generation:2});
  expect(pg("databases.credentials",{resource_id:db.resource_id})).toMatchObject({generation:2});
  expect(()=>pg("instances.delete",{resource_id:db.resource_id})).toThrow();
  pg("databases.delete",{resource_id:db.resource_id});
  const server=pg("instances.create",{version:"17"});
  expect(pg("databases.view",{resource_id:server.resource_id})).toMatchObject({kind:"dedicated",version:"17"});
  pg("instances.delete",{resource_id:server.resource_id});
});

test("storage observes object versions, idempotent requests, lifecycle and destructive confirmations",()=>{
  const run=fixture("object-storage","empty");
  const bucket=run("buckets.create");
  const {resource_id}=bucket;
  expect(run("buckets.create")).toEqual(bucket);
  expect(()=>run("buckets.create",{name:"changed"})).toThrow("reused");
  const uploaded=run("objects.upload",{resource_id});
  const {version_id,if_match}=uploaded;
  expect(run("objects.observe",{resource_id})).toMatchObject({version_id});
  expect(()=>run("objects.download",{resource_id})).toThrow();
  expect(run("objects.download",{resource_id,version_id,if_match}).url).toStartWith("https://example.invalid/");
  run("versioning.set",{resource_id});
  expect(()=>run("lifecycle.set",{resource_id})).toThrow("revision");
  expect(run("lifecycle.preview",{resource_id})).toMatchObject({current:{}});
  run("lifecycle.set",{resource_id,revision:2});
  expect(run("buckets.view",{resource_id})).toMatchObject({bytes:4,object_count:1,versioning:true});
  const key=run("credentials.create",{resource_id,revision:3});
  const rotated=run("credentials.rotate",{resource_id,revision:4});
  expect(()=>run("credentials.reveal",{resource_id,access_key:key.access_key})).toThrow();
  run("credentials.revoke",{resource_id,revision:5,access_key:rotated.access_key});
  run("buckets.deactivate",{resource_id,revision:6});
  expect(()=>run("objects.upload",{resource_id})).toThrow();
  run("buckets.reactivate",{resource_id,revision:7});
  expect(()=>run("buckets.delete",{resource_id,revision:8})).toThrow();
  expect(()=>run("buckets.purge",{resource_id,revision:8,confirm:"wrong"})).toThrow();
  run("buckets.purge",{resource_id,revision:8});
  run("buckets.delete",{resource_id,revision:9});
  expect(()=>run("buckets.view",{resource_id})).toThrow("not found");
});
