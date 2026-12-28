import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdirSync,existsSync,writeFileSync,lstatSync,realpathSync} from "node:fs";
import {join,resolve} from "node:path";
import {fromJsonString,toJsonString} from "@bufbuild/protobuf";
import {createSandbox,services} from "@spitzli/sandbox";
import {isSDK} from "./organization.js";
import {example} from "./examples.js";
import {root} from "./watch.js";

// Only read-only calls from the built-in, in-memory transport can seed a starter.
const reads=["listProducts","listProfiles","listOrganizations","listRecords","listBuckets","snapshot",
  "listModels","getStatus","readConfiguration","inspectCapabilities","inspect","get"];

export async function starter(id:string){
  if(!isSDK(id))throw Error("Choose a generated plugin SDK for --lab. For local actions use --watch --plugins "+id);
  // The fixture imports the Console tsconfig before the lab Vite server starts.
  // A fresh CLI kit has no generated $app configuration until the first sync.
  const ui=resolve(root,"apps/console/ui");
  if(!existsSync(join(ui,"node_modules/$app/tsconfig.json"))){
    await promisify(execFile)("bun",["--no-env-file","x","--bun","--no-install","svelte-kit","sync"],{cwd:ui});
  }
  const dir=resolve(ui,"lab",id);
  const entry=join(dir,"Preview.svelte");
  const fixture=join(dir,"fixture.ts");
  if(existsSync(dir)){
    if(realpathSync(dir)!==dir||![entry,fixture].every(path=>existsSync(path)&&lstatSync(path).isFile()))
      throw Error("The lab folder already exists. Provide both Preview.svelte and fixture.ts, or choose another folder.");
    return fixture;
  }
  const sandbox=createSandbox({plugins:[id]});
  const candidates=services[id].flatMap(s=>s.methods).filter(m=>m.methodKind==="unary"&&sandbox.methods.includes(m.parent.typeName+"/"+m.name));
  const method=reads.map(name=>candidates.find(m=>m.localName===name)).find(Boolean)??candidates[0];
  if(!method||method.methodKind!=="unary")throw Error("This SDK has no unary fixture to scaffold");
  const service=method.parent.name;
  const invoke=method.localName;
  const descriptor=service+".method."+invoke;
  const request=JSON.stringify(example(method,"42"));
  const body=method.input.typeName==="spitzli.billing.v1.Request"?JSON.stringify({inputJson:Buffer.from(request).toString("base64")}):request;
  const input=fromJsonString(method.input,body);
  let seed="{}";
  if(reads.includes(invoke)){
    const response=await sandbox.transport.unary(method as import("@bufbuild/protobuf").DescMethodUnary,undefined,3000,undefined,input);
    seed=toJsonString(method.output,response.message,{prettySpaces:2});
  }
  const typed='import { '+service+' } from "@spitzli/'+id+'"';
  const handler=`// Local server fixture. The browser only sees your response.
import { fromJsonString } from "@bufbuild/protobuf"
import { defineSandbox } from "@spitzli/plugin"
${typed}

const demo = ${seed}

export default defineSandbox({
  id: "${id}",
  service: ${service},
  scenarios: ["populated", "empty", "offline", "permission-denied", "slow"],
  create: scenario => ({
    ${invoke}() {
      return fromJsonString(${descriptor}.output, JSON.stringify(scenario === "empty" ? {} : demo))
    },
  }),
})
`;
  const component=`<script lang="ts">
  import { fromJsonString, toJsonString } from "@bufbuild/protobuf"
  import { createClient } from "@connectrpc/connect"
  import { createConnectTransport } from "@connectrpc/connect-web"
  ${typed}

  let { origin, revision }: { origin: string; revision: number } = $props()
  let output = $state("")
  let error = $state("")

  $effect(() => {
    const controller = new AbortController()
    const client = createClient(${service}, createConnectTransport({ baseUrl: origin + "/p/${id}" }))
    const request = fromJsonString(${descriptor}.input, ${JSON.stringify(body)})
    error = ""
    output = ""
    void client.${invoke}(request, { signal: controller.signal, headers: { "x-request-id": "lab-" + revision } })
      .then(result => { if (!controller.signal.aborted) output = toJsonString(${descriptor}.output, result, { prettySpaces: 2 }) })
      .catch(cause => { if (!controller.signal.aborted) error = String(cause) })
    return () => controller.abort()
  })
</script>

<section class="spitzli-card spitzli-stack">
  <h2 class="spitzli-heading">${service} · ${method.name}</h2>
  {#if error}<p role="alert">{error}</p>
  {:else if output}<pre>{output}</pre>
  {:else}<p role="status">Loading…</p>{/if}
</section>

<style>
  pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
`;
  mkdirSync(resolve(dir,".."),{recursive:true});
  if(realpathSync(resolve(dir,".."))!==resolve(dir,".."))throw Error("Use a regular lab directory");
  mkdirSync(dir);
  writeFileSync(fixture,handler,{flag:"wx"});
  writeFileSync(entry,component,{flag:"wx"});
  return fixture;
}
