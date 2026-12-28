import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {once} from "node:events";
import assert from "node:assert/strict";
import {chromium} from "playwright";
import {createClients} from "@spitzli/hetzner/node";
import {createConnectTransport} from "@connectrpc/connect-web";
import {createClient,Code} from "@connectrpc/connect";
import {VirtualMachines,VmState} from "@spitzli/hetzner";

const native=process.argv.includes("--native");
const child=spawn("bun",["--no-env-file","tools/plugin-dev.ts",...(native?["--native"]:["--plugins","hetzner,cloudflare,billing,stripe","--origin","http://localhost:5173"])],
  {stdio:["ignore","pipe","inherit"]});
const lines=createInterface({input:child.stdout});
let browser;
try {
  const [line]=await Promise.race([once(lines,"line",{signal:AbortSignal.timeout(120000)}),once(child,"exit").then(()=>{throw Error("CLI exited before ready")})]);
  const {origin,grpc}=JSON.parse(line);
  if(process.argv.includes("--rust-client")){
    const result=await promisify(execFile)("cargo",["run","--locked","--manifest-path","tools/plugin-dev/rust-smoke/Cargo.toml","--target-dir","sdk/rust/target","--",grpc],{timeout:300000});
    assert.match(result.stdout,/Rust gRPC consumer verified/);
  }
  const local=createClients({baseUrl:grpc,defaultTimeoutMs:5000}).virtualMachines;
  const web=createClient(VirtualMachines,createConnectTransport({baseUrl:origin}));
  const request={installationId:"9007199254740993"};
  assert.equal((await web.observe(request)).state,VmState.RUNNING);
  assert.equal((await local.observe(request)).state,VmState.RUNNING);
  assert.equal((await fetch(origin,{headers:{origin:"https://other.invalid"}})).status,403);
  assert.equal((await fetch(origin,{headers:{authorization:"Bearer synthetic"}})).status,403);
  assert.equal((await fetch(origin,{headers:{cookie:"unrelated=example",origin:"https://other.invalid"}})).status,403);
  assert.equal((await fetch(origin+"/__sandbox?scenario=empty",{method:"POST"})).status,400);
  browser=await chromium.launch();
  const tab=await browser.newPage({viewport:{width:390,height:900}});
  tab.setDefaultTimeout(15000);
  const errors=[];
  tab.on("pageerror",error=>errors.push(error.message));
  await tab.context().addCookies([{name:"unrelated",value:"example",url:"http://127.0.0.1:3000/",httpOnly:true}]);
  const navigation=await tab.goto(origin);
  assert.equal(navigation.status(),200);
  assert.match(await navigation.request().headerValue("cookie"),/unrelated=example/);
  await tab.locator("#catalog li").first().waitFor();
  assert.ok(await tab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const reset=async scenario=>{
    await tab.selectOption("select",scenario);
    const done=tab.waitForResponse(r=>r.request().method()==="POST"&&r.url().includes("__sandbox"));
    await tab.locator("form button").click();
    assert.equal((await done).status(),200);
  };
  await reset("empty");
  assert.equal((await local.observe(request)).state,VmState.ABSENT);
  await web.ensure({...request,profile:"small"});
  assert.equal((await local.observe(request)).state,VmState.RUNNING);
  if(!native){
    const cors=await fetch(origin+"/spitzli.provider.vm.v1.VirtualMachines/ListProfiles",{
      method:"OPTIONS",headers:{origin:"http://localhost:5173","access-control-request-headers":"x-request-id"}});
    assert.equal(cors.headers.get("access-control-allow-origin"),"http://localhost:5173");
    assert.match(cors.headers.get("access-control-allow-headers"),/X-Request-Id/i);
    assert.equal((await fetch(origin+"/__sandbox",{headers:{origin:"http://localhost:5173"}})).status,403);
    await tab.goto(origin+"/?lang=de");
    await tab.locator("#catalog li").first().waitFor();
    assert.equal(await tab.locator("form button").innerText(),"Mit Szenario zurücksetzen");
    await reset("permission-denied");
    await assert.rejects(web.listProfiles({}),err=>err.code===Code.PermissionDenied);
    await reset("read-only");
    await assert.rejects(local.delete(request),err=>err.code===Code.PermissionDenied);
  }
  assert.deepEqual(errors,[]);
  console.log("Browser, Connect-Web, Node gRPC and reset verified", native?"Rust":"mock");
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
