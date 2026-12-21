// Exercise a generated cloud-plugin template in a disposable local provider checkout.
// Usage: bun tools/plugin-dev/check-extension.mjs /path/to/clean/generated/project
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {cpSync,readFileSync,mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createInterface} from "node:readline";
import {chromium} from "playwright";

if(!process.argv[2])throw Error("Supply a trusted template checkout");
const source=resolve(process.argv[2]);
const dir=mkdtempSync(join(tmpdir(),"ps-extension-"));
let browser,child;
try{
  for(const name of ["Cargo.toml","Cargo.lock","rust-toolchain.toml","buf.yaml","buf.lock","manifest.yml","descriptor.bin","README.md","LICENSE","NOTICE","cli","provider","proto",".gitignore",".github"])
    cpSync(join(source,name),join(dir,name),{recursive:true});
  child=spawn("bun",["--no-env-file","tools/plugin-dev.ts","--extension-dir",dir,"--watch"],
    {stdio:["ignore","pipe","pipe"],env:{...process.env,PROVIDER_TOKEN:"do-not-inherit-this-test-value"}});
  let logs="";
  child.stderr.on("data",chunk=>{logs+=chunk});
  const lines=createInterface({input:child.stdout});
  lines.on("line",line=>{logs+=line});
  const [line]=await Promise.race([once(lines,"line",{signal:AbortSignal.timeout(320000)}),once(child,"exit").then(()=>{throw Error("Extension exited before readiness")})]);
  const {origin,mode}=JSON.parse(line);
  assert.equal(mode,"native");
  const call=async input=>fetch(origin+"/__actions/Read",{method:"POST",
    headers:{"Content-Type":"application/json","X-Sandbox-Action":"invoke"},body:JSON.stringify(input)});
  assert.equal((await call({project:{value:"1"}})).status,400);
  assert.equal((await call({settings:{unexpected:true}})).status,400);
  assert.deepEqual(await (await call({})).json(),{notice:"No notice configured"});
  const request={settings:{message:"My notice",showProject:true}};
  assert.deepEqual(await (await call(request)).json(),{notice:"My notice",project:"42"});
  browser=await chromium.launch();
  const panel=await browser.newPage();
  panel.setDefaultTimeout(20000);
  await panel.goto(origin);
  await panel.locator("#method option").first().waitFor({state:"attached"});
  assert.equal(await panel.inputValue("#method"),"Read");
  await panel.fill("#input",JSON.stringify(request));
  await panel.click("#run");
  await panel.waitForFunction(()=>document.querySelector("#result").textContent.includes("My notice"));
  const file=join(dir,"provider/src/main.rs");
  const original=readFileSync(file,"utf8");
  writeFileSync(file,original+'\ncompile_error!("expected test failure");\n');
  await panel.locator('#live[data-phase="error"]').waitFor();
  assert.deepEqual(await (await call(request)).json(),{notice:"My notice",project:"42"});
  writeFileSync(file,original.replace("No notice configured","Edited provider"));
  await panel.locator('#live[data-phase="ready"]').waitFor();
  assert.deepEqual(await (await call({})).json(),{notice:"Edited provider"});
  assert.doesNotMatch(logs+await panel.content()+JSON.stringify(await (await fetch(origin+"/__sandbox")).json()),/do-not-inherit-this-test-value|Bearer |PROVIDER_TOKEN|\b[\da-f]{64}\b/);
  console.log("Verified native extension, browser read, project scope, settings, failed build and hot recovery");
}finally{
  await browser?.close();
  if(child&&child.exitCode===null&&child.signalCode===null){
    const done=once(child,"exit",{signal:AbortSignal.timeout(5000)});
    child.kill();
    await done;
  }
  rmSync(dir,{recursive:true,force:true});
}
