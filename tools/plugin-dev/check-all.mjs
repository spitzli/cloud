import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {once} from "node:events";
import assert from "node:assert/strict";
import {chromium} from "playwright";
import {createClients} from "@spitzli/hetzner/node";

const child=spawn(process.execPath,["--import","tsx","tools/plugin-dev.ts","--all","--origin","http://localhost:5173"],{stdio:["ignore","pipe","inherit"]});
const lines=createInterface({input:child.stdout});
let browser;
try{
  const [line]=await Promise.race([once(lines,"line",{signal:AbortSignal.timeout(30000)}),once(child,"exit").then(()=>{throw Error("CLI exited before ready")})]);
  const {origin}=JSON.parse(line);
  const api=(id,path="/__sandbox")=>origin+"/p/"+id+path;
  const state=async id=>(await fetch(api(id))).json();
  const {entries}=await state("hetzner");
  assert.ok(entries.length>=39);
  const ports=new Set();
  for(const entry of entries){
    const info=await state(entry.id);
    assert.ok(info.methods.length+info.actions.length>0,entry.id+" lacks runnable operations");
    if(info.grpc){assert.ok(!ports.has(info.grpc));ports.add(info.grpc)}
  }
  assert.equal((await fetch(api("docker","/spitzli.provider.vm.v1.VirtualMachines/ListProfiles"),{method:"POST"})).status,404);
  assert.equal((await fetch(api("not-installed"))).status,404);
  const vm=createClients({baseUrl:(await state("hetzner")).grpc}).virtualMachines;
  assert.ok((await vm.listProfiles({})).profiles.length>0);
  const action=api("echo-demo","/__actions/demo.echo");
  const send=(headers={})=>fetch(action,{method:"POST",headers:{"Content-Type":"application/json",...headers},body:"{}"});
  assert.equal((await send()).status,403);
  assert.equal((await send({"x-sandbox-action":"invoke",origin:"http://localhost:5173"})).status,403);
  assert.equal((await fetch(api("stripe","/__sandbox?scenario=empty"),{method:"POST",headers:{"x-sandbox-action":"reset"}})).status,200);
  assert.equal((await state("billing")).scenario,"populated");
  assert.equal((await state("stripe")).scenario,"empty");
  assert.equal((await state("hetzner")).events.at(-1).method,"spitzli.provider.vm.v1.VirtualMachines/ListProfiles");
  browser=await chromium.launch();
  const page=await browser.newPage({viewport:{width:390,height:900}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  page.on("request",r=>{if(new URL(r.url()).origin!==origin)errors.push("External request")});
  for(const entry of entries){
    await page.goto(origin+"/?plugin="+entry.id);
    await page.locator("#method option").first().waitFor({state:"attached"});
    assert.equal(await page.locator("[aria-current]").getAttribute("data-plugin"),entry.id);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),entry.id+" overflow");
    await page.locator("#run").click();
    await page.waitForFunction(()=>/^(OK|Error)/.test(document.querySelector("#timing").textContent));
    if((await page.locator("#result").getAttribute("data-error"))!==null)errors.push(entry.id+" "+await page.locator("#method").inputValue()+" "+(await page.locator("#result").innerText()).slice(0,100));
  }
  await page.goto(origin+"/?plugin=hosting");
  await page.locator("#navigation").click();
  await page.fill("#search","no-such-plugin");
  assert.equal(await page.locator("nav").innerText(),"No matches");
  await page.fill("#search","docker");
  assert.equal(await page.locator("nav a").count(),1);
  await page.locator("#navigation").click();
  await page.selectOption("#method","WorkloadLogs.ReadRuntimeLogs");
  await page.fill("#input",'{"project":"42","resource":"demo"}');
  await page.click("#run");
  await page.waitForFunction(()=>document.querySelector("#result").textContent.includes("Ready on port"));
  await page.click("#example summary");
  await page.selectOption("#target","Node.js");
  assert.match(await page.locator("#snippet").innerText(),/hosting\/node/);
  await page.selectOption("#scenario","empty");
  await page.click("form button");
  await page.waitForFunction(()=>!document.querySelector("#method").disabled);
  assert.equal(await page.inputValue("#method"),"WorkloadLogs.ReadRuntimeLogs");
  assert.equal(JSON.parse(await page.inputValue("#input")).resource,"demo");
  await page.setViewportSize({width:1350,height:950});
  await page.goto(origin+"/?plugin=hetzner&lang=de");
  await page.locator("#catalog li").first().waitFor();
  assert.equal(await page.locator("#run").innerText(),"Anfrage ausführen");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.goto(origin+"/?plugin=unknown-thing");
  await page.locator("#status a").waitFor();
  assert.ok(await page.locator("#search").isDisabled());
  console.log(entries.length,"panels checked,",ports.size,"isolated gRPC listeners");
  assert.deepEqual(errors,[]);
}finally{
  await browser?.close();
  lines.close();
  if(child.exitCode===null){
    const exit=once(child,"exit");
    child.kill();
    const timer=setTimeout(()=>child.kill("SIGKILL"),3000);
    await exit;
    clearTimeout(timer);
  }
}
