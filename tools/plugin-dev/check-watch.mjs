// Exercise actual filesystem events without writing into an active developer checkout.
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import {cpSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename,join,resolve} from "node:path";
import {createInterface} from "node:readline";
import {chromium} from "playwright";
import {createClients} from "@spitzli/hetzner/node";

const root=resolve(import.meta.dirname,"../..");
const temp=mkdtempSync(join(tmpdir(),"spitzli-dx-"));
const file=p=>join(temp,p);
const read=p=>readFileSync(file(p),"utf8");
const write=(p,data)=>writeFileSync(file(p),data);
const children=new Set();
let browser;
async function start(...args){
  const child=spawn("bun",["--no-env-file","tools/plugin-dev.ts",...args],
    {cwd:temp,env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:["ignore","pipe","pipe"]});
  children.add(child);
  let stderr="";
  child.stderr.on("data",data=>{stderr=(stderr+data).slice(-1800)});
  const lines=createInterface({input:child.stdout});
  const signal=AbortSignal.timeout(60000);
  const started=new Promise((ok,fail)=>{
    signal.addEventListener("abort",()=>fail(Error("startup timeout: "+stderr)),{once:true});
    child.once("exit",()=>fail(Error("dev process stopped: "+stderr)));
    lines.on("line",line=>{if(line.startsWith('{"mode":'))ok(JSON.parse(line))});
  });
  return started;
}
async function stop(){
  await Promise.all([...children].map(async child=>{
    if(child.exitCode!==null||child.signalCode)return;
    const exited=once(child,"exit");
    child.kill();
    await exited;
  }));
  children.clear();
}
try{
  for(const name of ["package.json","bun.lock","bunfig.toml","tsconfig.json","contracts","buf.yaml","LICENSES/Apache-2.0.txt","NOTICE",
    "packages","apps/plugin-workbench","apps/ui/package.json","apps/video/package.json","apps/demo/package.json","apps/console/shell/package.json","apps/console/ui","examples/ui-only-plugin/package.json",
    "sdk/rust","sdk/version.json","sdk/organization.json","tools/plugin-dev","tools/plugin-dev.ts","tools/plugin-sdks.mjs",
    "tools/plugin-rust-sdks.mjs","tools/plugin-validators.mjs","tools/hetzner-sandbox/bridge.ts"]){
    cpSync(join(root,name),file(name),{recursive:true,filter:path=>!path.endsWith("apps/console/ui/lab")&&!path.endsWith("apps/console/ui/build")&&!path.endsWith("apps/plugin-workbench/build")&&!["target","node_modules",".svelte-kit",".svelte-kit-lab",".git"].includes(basename(path))&&!basename(path).startsWith(".env")});
  }
  execFileSync("bun",["install","--offline","--ignore-scripts","--frozen-lockfile"],{cwd:temp,stdio:"pipe"});
  const {origin,ui,grpc}=await start("--ui");
  assert.ok(origin&&ui&&grpc);
  const vm=createClients({baseUrl:grpc,defaultTimeoutMs:5000}).virtualMachines;
  browser=await chromium.launch();
  const workbench=await browser.newPage();
  const lab=await browser.newPage();
  for(const page of [workbench,lab]){
    page.setDefaultTimeout(14000);
    page.on("pageerror",error=>console.error(error.message.slice(0,160)));
  }
  await workbench.goto(origin);
  await workbench.locator("#catalog li").first().waitFor();
  await lab.goto(ui);
  await lab.locator('[data-vm-state="Running"]').waitFor();
  await lab.locator("[data-power]").click();
  await lab.locator('[data-vm-state="Stopped"]').waitFor();
  await lab.locator("#profile-filter").fill("arm");
  await lab.evaluate(()=>{window.marker="retained"});
  await workbench.evaluate(()=>{window.marker="retained"});
  const component="apps/console/ui/src/routes/lab/+page.svelte";
  const original=read(component);
  write(component,original.replace("VM profiles","Edited VM profiles"));
  await lab.getByText("Edited VM profiles",{exact:true}).waitFor();
  assert.equal(await lab.evaluate(()=>window.marker),"retained");
  assert.equal(await lab.inputValue("#profile-filter"),"arm");
  await lab.locator('[data-vm-state="Stopped"]').waitFor();
  console.log("Svelte HMR preserved the document, filter and server-side VM state");
  const input='{"installationId":"9007199254740993"}';
  await workbench.selectOption("#method","VirtualMachines.Observe");
  await workbench.fill("#input",input);
  const html="apps/plugin-workbench/src/routes/+page.svelte";
  await workbench.route("**/panel.js?hmr=*",route=>route.abort(),{times:1});
  write(html,read(html).replace("Run request","Try now"));
  await workbench.locator('#live[data-phase="error"]').waitFor();
  assert.equal(await workbench.inputValue("#input"),input);
  write(html,read(html).replace("Try now","Send now"));
  await workbench.getByRole("button",{name:"Send now"}).waitFor();
  await workbench.waitForFunction(()=>document.querySelector("#method").value==="VirtualMachines.Observe");
  assert.equal(await workbench.inputValue("#input"),input);
  assert.equal(await workbench.evaluate(()=>window.marker),"retained");
  await workbench.press("#input","Control+Enter");
  await workbench.waitForFunction(()=>document.querySelector("#result").textContent.includes("STOPPED"));
  console.log("Panel replacement preserved the draft and did not restart the VM");
  const handler="packages/sandbox/src/hetzner.ts";
  const source=read(handler);
  write(handler,source+"\nexport const invalid = ;");
  await workbench.locator('#live[data-phase="error"]').waitFor();
  assert.equal((await vm.listProfiles({})).profiles[0].serverType,"cx23");
  write(handler,source.replace('serverType: "cx23"','serverType: "cx99"'));
  await workbench.getByText(/small · cx99/).waitFor();
  assert.equal((await vm.listProfiles({})).profiles[0].serverType,"cx99");
  await lab.locator('[data-vm-state="Running"]').waitFor();
  assert.equal(await lab.inputValue("#profile-filter"),"arm");
  const proto="contracts/spitzli/provider/vm/v1/vm.proto";
  const schema=read(proto);
  write(proto,schema+"\nmessage Invalid {\n");
  await workbench.locator('#live[data-phase="error"]').waitFor();
  write(proto,schema.replace("message CatalogRequest {}","message CatalogRequest { string filter_text = 22; }"));
  await workbench.locator('#live[data-phase="ready"]').waitFor();
  assert.match(read("packages/providers/hetzner/spitzli/provider/vm/v1/vm_pb.d.ts"),/filterText/);
  assert.ok(existsSync(file("sdk/rust/hetzner/descriptor.bin")));
  await workbench.selectOption("#method","VirtualMachines.ListProfiles");
  await workbench.fill("#input",'{"filterText":"demo"}');
  await workbench.click("#run");
  await workbench.waitForFunction(()=>document.querySelector("#result").textContent.includes("cx99"));
  console.log("Mock and schema error recovery, stable gRPC listener and regenerated browser client verified");
  await browser.close();browser=undefined;
  await stop();
  const fixture="profiles.ts";
  write("demo.json",JSON.stringify({name:"custom"}));
  write(fixture,`
    import data from "./demo.json";
    import {defineSandbox} from "@spitzli/plugin";
    import {VirtualMachines} from "@spitzli/hetzner";
    export default defineSandbox({id:"hetzner",service:VirtualMachines,scenarios:["populated"],
      create:()=>({listProfiles:()=>({profiles:[{name:data.name}]})})});
  `);
  const custom=await start("--fixture",fixture);
  const client=createClients({baseUrl:custom.grpc,defaultTimeoutMs:5000}).virtualMachines;
  assert.equal((await client.listProfiles({})).profiles[0].name,"custom");
  const updates=await fetch(custom.origin+"/__watch",{signal:AbortSignal.timeout(12000)});
  const reader=updates.body.getReader();
  await reader.read();
  write("demo.json",JSON.stringify({name:"edited"}));
  let buffer="";
  while(!buffer.includes('"revision":1')){
    const next=await reader.read();
    assert.ok(!next.done);
    buffer+=new TextDecoder().decode(next.value);
  }
  await reader.cancel();
  assert.equal((await client.listProfiles({})).profiles[0].name,"edited");
  console.log("Local fixture hot swap verified");
  await stop();
  const parallel=await start("--ui");
  const starter=await start("--lab","stripe");
  // Both Vite processes start with the same preferred port. Validate the
  // actual origins (the two preview paths are different even on one port).
  const previewOrigin=new URL(starter.ui).origin;
  const demoOrigin=new URL(parallel.ui).origin;
  assert.notEqual(previewOrigin,demoOrigin);
  for(const session of [starter,parallel]){
    const actual=new URL(session.ui).origin;
    assert.equal(await (await fetch(actual+"/__lab-ready")).text(),session.origin);
    const preflight=await fetch(session.origin,{method:"OPTIONS",headers:{origin:actual}});
    assert.equal(preflight.headers.get("access-control-allow-origin"),actual);
    const other=actual===demoOrigin?previewOrigin:demoOrigin;
    assert.equal((await fetch(session.origin,{method:"OPTIONS",headers:{origin:other}})).status,403);
    assert.ok((await (await fetch(session.origin)).text()).includes('data-ui="'+session.ui+'"'));
  }
  assert.equal((await fetch(parallel.ui)).status,200);
  browser=await chromium.launch();
  const preview=await browser.newPage();
  preview.setDefaultTimeout(12000);
  await preview.goto(starter.ui);
  await preview.getByText("Billing · ListProducts").waitFor();
  await preview.locator("pre").filter({hasText:"Hosted"}).waitFor();
  await preview.evaluate(()=>{window.marker="starter"});
  const example="apps/console/ui/lab/stripe/";
  const initial=read(example+"fixture.ts");
  write(example+"fixture.ts",initial.replace("Hosted","Local product"));
  await preview.locator("pre").filter({hasText:"Local product"}).waitFor();
  write(example+"Preview.svelte",read(example+"Preview.svelte").replace("Billing · ListProducts","Local catalog"));
  await preview.getByText("Local catalog").waitFor();
  assert.equal(await preview.evaluate(()=>window.marker),"starter");
  await stop();
  await start("--lab","stripe");
  assert.match(read(example+"fixture.ts"),/Local product/);
  assert.match(read(example+"Preview.svelte"),/Local catalog/);
  console.log("Typed Stripe starter, live edits and non-destructive reopen verified");
  await stop();
  execFileSync("bun",["--no-env-file","-e",`
    import {starter} from "./tools/plugin-dev/starter.ts";
    import {services} from "@spitzli/sandbox";
    for(const id of Object.keys(services)) await starter(id);
  `],{cwd:temp,stdio:"inherit"});
  execFileSync("bun",["run","console:ui:check"],{cwd:temp,stdio:"inherit"});
  console.log("All generated SDK UI starters typechecked");
}finally{
  await browser?.close();
  await stop();
  rmSync(temp,{recursive:true,force:true});
}
