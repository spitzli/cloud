// Plan one coordinated version so mock handlers and generated descriptors always match.
import {analyzeCommits} from "@semantic-release/commit-analyzer";
import semver from "semver";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";

const read=file=>JSON.parse(readFileSync(file,"utf8"));
const current=read("sdk/version.json").version;
const run=(cmd,...args)=>execFileSync(cmd,args,{stdio:"inherit"});
const git=(...args)=>execFileSync("git",args,{encoding:"utf8"}).trim();
const paths=["contracts/example","contracts/spitzli/provider","contracts/spitzli/plugin","contracts/spitzli/billing","contracts/spitzli/stripe",
  "packages/plugin","packages/sandbox","packages/providers","tools/plugin-sdks.mjs","tools/plugin-validators.mjs","tools/plugin-rust-sdks.mjs","tools/pack-plugin-sdks.mjs"];

export async function nextVersion(version,messages){
  const commits=messages.map((message,i)=>({message,hash:String(i)}));
  const bump=await analyzeCommits({preset:"conventionalcommits"},{cwd:process.cwd(),commits,logger:{log(){}}});
  return bump?semver.inc(version,bump==="major"&&semver.major(version)===0?"minor":bump):null;
}
async function plan(base="HEAD",version=current) {
  const last=git("log","-1","--format=%H",base,"--","sdk/version.json");
  if(!last)return null;
  const messages=git("log","--no-merges","--format=%B%x00",last+"..HEAD","--",...paths)
    .split("\0").map(x=>x.trim()).filter(Boolean);
  return nextVersion(version,messages);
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
  } else throw Error("Use the manual Core release workflow on main to publish SDK packages");
}
