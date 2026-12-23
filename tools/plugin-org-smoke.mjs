// Rehearse a patch bump with the same updater version as the pinned Action.
// Only the generated version checker runs. No code from a provider is loaded.
import {createRequire} from "node:module";
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {join,resolve,dirname} from "node:path";
import {tmpdir} from "node:os";
import {inc} from "semver";
import assert from "node:assert/strict";
const root=resolve(".sandbox/release-tool/node_modules/release-please");
const require=createRequire(import.meta.url);
assert.equal(require(root+"/package.json").version,"17.3.0");
const {Version}=require(root+"/build/src/version.js");
const types=Object.fromEntries(["json","yaml","toml"].map(type=>[type,require(root+"/build/src/updaters/generic-"+type+".js")["Generic"+type[0].toUpperCase()+type.slice(1)]]));
const {Generic}=require(root+"/build/src/updaters/generic.js");
const work=mkdtempSync(join(tmpdir(),"plugin-versions-"));
const read=p=>readFileSync(p,"utf8");
const out=resolve(".sandbox/releases");
let changes=0,locks=0,count=0;
try{
  for(const entry of JSON.parse(read(join(out,"inventory.json")))){
    assert.match(entry.repository,/^[a-z0-9][a-z0-9._-]*$/);
    const overlay=join(out,entry.repository);
    const dest=join(work,entry.repository);
    const config=JSON.parse(read(join(overlay,"release-please-config.json"))).packages["."];
    const next=inc(entry.version,entry.version.includes("-")?"prerelease":"patch");
    const version=Version.parse(next);
    for(const field of config["extra-files"]){
      const path=field.path;
      assert.match(path,/^[\w./-]+$/);
      assert.ok(!path.includes("..")&&!path.startsWith("/"));
      const target=join(dest,path);
      const cache=join(".sandbox/org-cache",entry.repository,path.replaceAll("/","_"));
      let source;
      try{source=read(join(overlay,path))}catch{source=read(cache)}
      const updater=field.type==="generic"?new Generic({version}):new types[field.type](field.jsonpath,version);
      const updated=updater.updateContent(source);
      assert.notEqual(updated,source,entry.repository+" "+path);
      mkdirSync(dirname(target),{recursive:true});
      writeFileSync(target,updated);
      changes++;
      if(path==="Cargo.lock")locks++;
    }
    writeFileSync(join(dest,"VERSION"),next+"\n");
    writeFileSync(join(dest,".release-please-manifest.json"),JSON.stringify({".":next}));
    execFileSync("python3",["-I",join(overlay,".github/check-plugin-versions.py")],{cwd:dest});
    count++;
  }
  console.log("Verified",count,"repositories,",changes,"version updates,",locks,"real Cargo.lock files");
}finally{rmSync(work,{recursive:true,force:true})}
