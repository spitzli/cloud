// Plan one coordinated version so mock handlers and generated descriptors always match.
import {analyzeCommits} from "@semantic-release/commit-analyzer";
import semver from "semver";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const read=file=>JSON.parse(readFileSync(file,"utf8"));
const current=read("sdk/version.json").version;
const catalog=Object.keys(read("packages/providers/catalog.json"));
const repository="spitzli/cloud";
const run=(cmd,...args)=>execFileSync(cmd,args,{stdio:"inherit"});
const git=(...args)=>execFileSync("git",args,{encoding:"utf8"}).trim();
const paths=["contracts/example","contracts/spitzli/provider","contracts/spitzli/plugin","contracts/spitzli/billing","contracts/spitzli/stripe",
  "packages/plugin","packages/sandbox","packages/providers","tools/plugin-sdks.mjs","tools/plugin-validators.mjs","tools/plugin-rust-sdks.mjs","tools/pack-plugin-sdks.mjs"];

export async function nextVersion(version,messages){
  const commits=messages.map((message,i)=>({message,hash:String(i)}));
  const bump=await analyzeCommits({preset:"conventionalcommits"},{cwd:process.cwd(),commits,logger:{log(){}}});
  return bump?semver.inc(version,bump):null;
}
async function plan(base="HEAD",version=current) {
  const last=git("log","-1","--format=%H",base,"--","sdk/version.json");
  if(!last)return null;
  const messages=git("log","--no-merges","--format=%B%x00",last+"..HEAD","--",...paths)
    .split("\0").map(x=>x.trim()).filter(Boolean);
  return nextVersion(version,messages);
}

async function remote(url) {
  const response=await fetch(url,{headers:{"user-agent":"spitzli-cloud-sdk-release (https://github.com/spitzli/cloud)"},signal:AbortSignal.timeout(15000)});
  if(response.status===404)return;
  if(!response.ok)throw Error("Registry lookup failed: "+response.status);
  return response.json();
}
export function verifyExisting(name,expected,actual) {
  if(actual===undefined)return false;
  if(actual!==expected)throw Error("Existing artifact differs: "+name);
  return true;
}
async function publishNpm() {
  const base="target/plugin-sdks";
  const manifest=read(join(base,"manifest.json"));
  for (const id of [...catalog,"plugin","sandbox"]) {
    const name="@spitzli/"+id;
    const item=manifest.find(entry=>entry.name===name);
    const file="spitzli-"+id+"-"+current+".tgz";
    if(item?.version!==current||item.filename!==file)throw Error("Invalid manifest entry "+name);
    const path=join(base,file);
    const hash="sha512-"+createHash("sha512").update(readFileSync(path)).digest("base64");
    if(hash!==item.integrity)throw Error("Tarball changed: "+name);
    const existing=await remote("https://registry.npmjs.org/@spitzli%2f"+id+"/"+current);
    if(verifyExisting(name,hash,existing && (existing.dist?.integrity??null)))continue;
    run("npm","publish",path,"--registry=https://registry.npmjs.org/","--ignore-scripts","--access","public","--provenance");
  }
}
async function publishRust(){
  let published=0;
  for(const id of catalog){
    const name="spitzli-"+id;
    const file="sdk/rust/target/package/"+name+"-"+current+".crate";
    const hash=createHash("sha256").update(readFileSync(file)).digest("hex");
    const existing=await remote("https://crates.io/api/v1/crates/"+name+"/"+current);
    if(!verifyExisting(name,hash,existing && (existing.version?.checksum??null))){
      // Keep new-version bursts small. A stopped job can resume at the same commit.
      if(published++ >= 15)await delay(65000);
      run("cargo","publish","--locked","--manifest-path","sdk/rust/Cargo.toml","-p",name,"--registry","crates-io");
    }
    await delay(1100);
  }
}
if(import.meta.main) {
  const action=process.argv[2]??"plan";
  if(!semver.valid(current)||semver.prerelease(current))throw Error("Expected stable version");
  if(action==="plan")console.log((await plan())??"");
  else if(action==="verify-bump"){
    const before=process.argv[3];
    if(!/^[a-f0-9]{40}$/.test(before))throw Error("Missing previous commit");
    git("merge-base","--is-ancestor",before,"HEAD");
    if(git("ls-tree","--name-only",before,"sdk/version.json")){
      const previous=JSON.parse(git("show",before+":sdk/version.json")).version;
      const minimum=await plan(before,previous);
      if(!semver.gt(current,previous)|| (minimum && semver.lt(current,minimum)))
        throw Error("SDK update must increase "+previous+" to at least "+minimum);
    }
  } else if(action==="prepare"){
    const version=await plan();
    if(!version)throw Error("No releasable SDK changes");
    if(git("status","--porcelain","--","sdk","packages","bun.lock"))throw Error("Use a clean checkout");
    writeFileSync("sdk/version.json",JSON.stringify({version})+"\n");
    run("bun","run","plugins:generate");
    run("bun","install","--ignore-scripts");
    run("bun","run","plugins:check");
    console.log("Prepared "+version);
  } else {
    if(process.env.GITHUB_ACTIONS!=="true"||process.env.GITHUB_REPOSITORY!==repository||
       process.env.GITHUB_REF!=="refs/heads/main"||process.env.SDK_RELEASE_VERSION!==current||
       process.env.GITHUB_SHA!==git("rev-parse","HEAD")||git("status","--porcelain"))
      throw Error("Publishing requires a verified clean main release checkout");
    if(action==="publish-npm")await publishNpm();
    else if(action==="publish-rust")await publishRust();
    else throw Error("Unknown action");
  }
}
