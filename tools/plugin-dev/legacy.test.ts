import {test, expect} from "bun:test";
import {localPage} from "./legacy.js";

function fixture(id:string, scenario="populated") {
  const page=localPage(id,scenario)!;
  return (name:string, input?:Record<string,unknown>)=>{
    const action=page.actions[name]!;
    return action.run(input??action.sample);
  };
}

test("echo and note resources stay within a single page",()=>{
  const a=fixture("echo-demo","empty"), b=fixture("echo-demo","empty");
  expect(a("demo.echo",{})).toEqual({message:"",projectID:"42"});
  expect(a("demo.operator")).toMatchObject({version:2,title:"Echo demo"});
  expect(()=>a("demo.echo",{message:"line\nbreak"})).toThrow();
  expect(()=>a("notes.create",{name:"x".repeat(81)})).toThrow();
  const {resource}=a("notes.create") as {resource:{id:string}};
  const target={resource_id:resource.id};
  expect(a("notes.view",target)).toMatchObject({title:"Note"});
  expect(a("notes.secret",target)).toEqual({value:"echo:"+resource.id});
  expect(()=>b("notes.view",target)).toThrow();
  a("notes.delete",target);
  expect(()=>a("notes.view",target)).toThrow();
});

test("archive creation is idempotent and produces synthetic transfer metadata only after generation",()=>{
  const run=fixture("archives","empty");
  expect(run("archives.sources")).toMatchObject({maxRetentionSeconds:86400});
  const first=run("archives.create");
  expect(run("archives.create")).toEqual(first);
  expect(run("archives.status")).toMatchObject({state:"pending",jobID:null});
  expect(()=>run("archives.download")).toThrow();
  run("archives.generate");
  expect(run("archives.status")).toMatchObject({state:"ready",job:{state:"completed"}});
  const transfer=run("archives.download") as {path:string};
  expect(transfer.path.startsWith("/__sandbox/archives/")).toBeTrue();
  expect(transfer).toMatchObject({version:1,method:"GET",exactBytes:1024});
  run("archives.delete");
  expect(()=>run("archives.status")).toThrow();
});

test("archives reject unknown source IDs and free text in diagnostics",()=>{
  const run=fixture("archives");
  const input={request_id:crypto.randomUUID(),kind:"report",source_id:"42",retention_seconds:3600};
  expect(()=>run("archives.create",{...input,source_id:"999"})).toThrow();
  expect(()=>run("archives.create",{...input,retention_seconds:86401})).toThrow();
  const report={request_id:input.request_id,kind:"diagnostics",retention_seconds:3600,
    diagnostics:{version:1,state:"finished",builds:[],checks:[]}};
  expect(()=>run("archives.create",{...report,diagnostics:{...report.diagnostics,checks:[{note:"arbitrary"}]}})).toThrow();
  expect(run("archives.create",report)).toMatchObject({resource:{id:input.request_id,name:"Structured diagnostics"}});
  expect(()=>run("archives.create",input)).toThrow();
});

test("checklist counts distinct steps and resets locally",()=>{
  const run=fixture("release-checklist");
  expect(run("checklist.view")).toMatchObject({completed:0,total:3});
  run("checklist.toggle");
  expect(run("checklist.toggle")).toMatchObject({completed:1});
  expect(()=>run("checklist.toggle",{index:3,checked:true})).toThrow();
  expect(run("checklist.reset")).toMatchObject({completed:0});
});

test("provider fixtures limit scope, redact credentials and avoid delivery",()=>{
  const server=fixture("lumaserv-compute");
  expect(server("servers.panel")).toMatchObject({version:2,title:"Cloud servers"});
  expect(server("servers.get")).toMatchObject({online:true});
  expect(server("servers.list",{page:2})).toMatchObject({servers:[]});
  expect(()=>server("servers.list",{page:0})).toThrow();
  const repo=fixture("github-repository");
  expect(repo("repository.resolve")).toMatchObject({repositoryID:"9007199254740993"});
  expect(repo("repository.archive")).toMatchObject({simulated:true});
  expect(()=>repo("repository.archive",{commit:"main"})).toThrow();
  const mail=fixture("mail-relay");
  expect(mail("Describe")).toMatchObject({protocol:"webdock.mail.v1"});
  expect(()=>mail("Submit",{attempt:"fixture-1",mime:"raw"})).toThrow();
  expect(mail("Submit")).toMatchObject({state:"ACCEPTED",simulated:true});
  expect(()=>mail("Submit")).toThrow();
});

test("read-only and failure scenarios apply to every adapter",()=>{
  for (const [id,name] of [["archives","archives.generate"],["archives","archives.delete"],
    ["echo-demo","notes.create"],["release-checklist","checklist.toggle"],["mail-relay","Submit"]] as const){
    expect(()=>fixture(id,"read-only")(name)).toThrow("Permission denied");
  }
  expect(fixture("archives","read-only")("archives.status")).toMatchObject({state:"ready"});
  expect(()=>fixture("echo-demo","offline")("demo.echo")).toThrow("Offline");
  expect(()=>fixture("lumaserv-compute","permission-denied")("servers.list")).toThrow("Permission denied");
  expect(()=>fixture("github-repository","rate-limited")("repository.resolve")).toThrow("Rate limited");
  expect(localPage("unknown","empty")).toBeUndefined();
});
