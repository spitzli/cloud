// Run a copied CLI from outside the Cloud tree. Only Bun and ordinary Unix tools on PATH.
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,copyFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {chromium} from "playwright";
import catalog from "../packages/providers/catalog.json" with {type:"json"};
import assert from "node:assert/strict";
const home=mkdtempSync(join(tmpdir(),"spitzli-cli-"));
const bin=join(home,"bin");
mkdirSync(bin);
const cli=join(bin,"spitzli");
copyFileSync(resolve("target/debug/spitzli"),cli);
for(const name of ["bun","sh","tar","gzip","git"])symlinkSync(Bun.which(name),join(bin,name));
const env={HOME:process.env.HOME,PATH:bin,SPITZLI_DEV_HOME:join(home,"cache")};
let cwd=home;
const call=(...args)=>execFileSync(cli,args,{cwd,env,encoding:"utf8",stdio:["ignore","pipe","inherit"],timeout:120_000});
const run=(...args)=>JSON.parse(call("--output","json",...args));
let browser;
let running;
async function stop() {
  if(!running||running.exitCode!==null||running.signalCode)return;
  const exited=once(running,"exit");
  running.kill("SIGTERM");
  await exited;
}
async function start(...args){
  running=spawn(cli,args,{env,cwd,stdio:["ignore","pipe","inherit"]});
  return new Promise((ok,fail)=>{
    const lines=createInterface({input:running.stdout});
    const timer=setTimeout(()=>fail(Error("Sandbox timeout")),90000);
    running.once("exit",()=>{clearTimeout(timer);fail(Error("Sandbox exited"))});
    lines.on("line",line=>{if(line.startsWith('{"mode":')){clearTimeout(timer);ok(JSON.parse(line))}});
  });
}
try{
  assert.ok(run("doctor").ok);
  assert.equal(run("sandbox","status").running,false);
  const a=run("sandbox","start","--all");
  assert.ok(a.count>=39);
  assert.equal(a.version,1);
  assert.equal(run("sandbox","reset","--plugin","stripe","--scenario","empty").scenario,"empty");
  assert.equal(run("sandbox","status","--plugin","hetzner").scenario,"populated");
  assert.equal(run("sandbox","stop").running,false);
  console.log("Bundled kit and isolated sandbox lifecycle passed");
  call("plugin","create","invoice-status","--namespace","acme.invoices.v1");
  cwd=join(home,"invoice-status");
  assert.equal(existsSync(join(cwd,"cli")),false);
  assert.match(readFileSync(join(cwd,"manifest.yml"),"utf8"),/title: Invoice status/);
  assert.match(readFileSync(join(cwd,".github/workflows/ci.yml"),"utf8"),/proto\/acme\/invoices\/v1\/invoice_status.proto/);
  assert.ok(existsSync(join(cwd,".github/workflows/release.yml")));
  call("plugin","validate");
  writeFileSync(join(cwd,"descriptor.bin"),"stale");
  assert.throws(()=>execFileSync(cli,["plugin","descriptor","--check"],{env,cwd,stdio:"pipe"}));
  call("plugin","descriptor");
  call("plugin","descriptor","--check");
  call("sdk","generate");
  call("plugin","validate");
  cwd=home;
  assert.throws(()=>execFileSync(cli,["plugin","create","invoice-status","--namespace","acme.invoices.v1"],{env,cwd,stdio:"pipe"}));
  console.log("Bundled Rust extension, descriptor repair and SDK generation passed without Cargo");
  call("plugin","create","weather-card");
  cwd=join(home,"weather-card");
  const metadata=JSON.parse(readFileSync(join(cwd,"plugin.json")));
  assert.equal(metadata.id,"local.weather-card");
  call("plugin","test");
  call("plugin","build");
  call("plugin","validate");
  writeFileSync(join(cwd,"plugin.json"),JSON.stringify({...metadata,title:"Unbuilt draft"}));
  assert.throws(()=>execFileSync(cli,["plugin","validate"],{env,cwd,stdio:"pipe"}));
  writeFileSync(join(cwd,"plugin.json"),JSON.stringify(metadata));
  const path=join(cwd,"dist/index.html");
  const page=readFileSync(path);
  writeFileSync(path,"invalid");
  assert.throws(()=>execFileSync(cli,["plugin","validate"],{env,cwd,stdio:"pipe"}));
  writeFileSync(path,page);
  call("sdk","update","--plugins","hetzner,stripe");
  assert.ok(readFileSync(join(cwd,".spitzli/providers/stripe/node.js"),"utf8").includes("createClients"));
  mkdirSync(join(cwd,"proto/weather/v1"),{recursive:true});
  writeFileSync(join(cwd,"buf.yaml"),"version: v2\nmodules:\n  - path: proto\n");
  writeFileSync(join(cwd,"proto/weather/v1/weather.proto"),'syntax = "proto3"; package weather.v1; message Weather { string city=1; }');
  call("sdk","generate");
  assert.match(readFileSync(join(cwd,".spitzli/generated/weather/v1/weather_pb.ts"),"utf8"),/WeatherSchema/);
  const old=readFileSync(join(cwd,".spitzli/generated/weather/v1/weather_pb.ts"));
  writeFileSync(join(cwd,"proto/weather/v1/weather.proto"),'syntax = "proto3"; invalid');
  assert.throws(()=>execFileSync(cli,["sdk","generate"],{env,cwd,stdio:"pipe"}));
  assert.deepEqual(readFileSync(join(cwd,".spitzli/generated/weather/v1/weather_pb.ts")),old);
  writeFileSync(join(cwd,"proto/weather/v1/weather.proto"),'syntax = "proto3"; package weather.v1; message Weather { string city=1; }');
  call("sdk","generate");
  const session=await start("plugin","dev");
  browser=await chromium.launch();
  const tab=await browser.newPage();
  tab.setDefaultTimeout(12000);
  await tab.goto(session.ui);
  await tab.locator('input[type="checkbox"]').first().waitFor();
  await tab.locator('input[type="checkbox"]').first().check();
  await tab.evaluate(()=>{window.marker="alive"});
  const component=join(cwd,"src/routes/+page.svelte");
  const content=readFileSync(component,"utf8");
  writeFileSync(component,content.replace("</script>",'</script>\n<p>Live component update</p>'));
  await tab.getByText("Live component update").waitFor();
  assert.equal(await tab.evaluate(()=>window.marker),"alive");
  assert.ok(await tab.locator('input[type="checkbox"]').first().isChecked());
  await stop();
  console.log("Standalone SvelteKit creation, build, validation, rejection of changed files and HMR passed");
  cwd=home;
  // Run a standalone lab first, before ui dev has generated any Kit files.
  const labs=process.argv.includes("--all-labs")?Object.keys(catalog):["stripe"];
  const errors=[];
  tab.on("pageerror",error=>errors.push(error.message));
  await tab.setViewportSize({width:390,height:900});
  for(const id of labs){
    console.log("Checking UI lab",id);
    const lab=await start("ui","lab",id);
    await tab.goto(lab.ui);
    await tab.locator('section pre, section [role="alert"]').first().waitFor();
    assert.equal(await tab.locator('[role="alert"]').count(),0,id);
    const title=await tab.locator("section h2").first().innerText();
    assert.ok(catalog[id].includes(title.split(" · ")[0]),id+" unexpected service "+title);
    const output=await tab.locator("section pre").first().innerText();
    assert.ok(JSON.parse(output),id);
    if(id==="stripe")assert.match(output,/Hosted/);
    assert.ok(await tab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),id+" overflow");
    assert.deepEqual(errors,[]);
    await stop();
  }
  const ui=await start("ui","dev");
  const bound=new URL(ui.ui);
  assert.notEqual(bound.origin,ui.origin);
  assert.equal(await (await fetch(bound.origin+"/__lab-ready")).text(),ui.origin);
  // A second lab must never accept another session's listener as its own.
  assert.throws(()=>execFileSync(cli,["ui","lab","stripe","--ui-port",bound.port],
    {cwd,env,stdio:"pipe",timeout:60000}),error=>
    error.status!==null && String(error.stderr).includes("Port "+bound.port+" is already in use"));
  await tab.goto(ui.ui);
  await tab.locator("[data-profile=arm]").waitFor();
  await stop();
  console.log("Bun-only UI dev and Stripe lab passed");
}finally{
  await browser?.close();
  await stop();
  try{call("sandbox","stop")}catch{}
  rmSync(home,{recursive:true,force:true});
}
