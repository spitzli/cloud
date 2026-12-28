// Bun-side project operations. Only explicit CLI commands can invoke this module.
import {createHash} from 'node:crypto';
import {cpSync,realpathSync,existsSync,readFileSync,writeFileSync,mkdirSync,renameSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {loadUiPlugins} from '../apps/console/plugin-registry.js';
import {regenerate} from './plugin-dev/generate.mjs';
import {watch} from 'chokidar';

const [action,folder,slug]=process.argv.slice(2);
const root=resolve(import.meta.dir,'..');
const project=resolve(folder??'.');
const json=(name:string)=>JSON.parse(readFileSync(name,'utf8')) as Record<string,unknown>;
const save=(name:string,value:unknown)=>writeFileSync(name,JSON.stringify(value,null,2)+'\n');
async function projectSdk(){
  const local=join(project,'.spitzli');
  mkdirSync(local,{recursive:true});
  if(realpathSync(local)!==local)throw Error("Expected a local .spitzli directory");
  const scratch=mkdtempSync(join(local,'generate-'));
  const dest=join(local,'generated');
  try{
    if(existsSync(join(project,'manifest.yml'))&&existsSync(join(project,'cli/Cargo.toml'))){
      const pin=Bun.spawn(['cargo','run','--locked','-p','cloud-plugin','--','descriptor'],{cwd:project,stdout:'inherit',stderr:'inherit'});
      if(await pin.exited!==0)throw Error("Descriptor generation failed");
    }
    const template={version:"v2",plugins:[{local:[process.execPath,"--no-env-file",join(root,"node_modules/.bin/protoc-gen-es")],
      out:join(scratch,'output'),opt:["target=ts","import_extension=js"]}]};
    const proc=Bun.spawn([process.execPath,"--no-env-file",join(root,"node_modules/.bin/buf"),"generate","--template",JSON.stringify(template),"--include-imports"],
      {cwd:project,stdout:'inherit',stderr:'inherit'});
    if(await proc.exited!==0)throw Error("Plugin SDK generation failed");
    const backup=join(scratch,'old');
    if(existsSync(dest)){
      if(realpathSync(dest)!==dest||!existsSync(join(dest,'.generated-by-spitzli')))throw Error("Unmanaged SDK output");
      renameSync(dest,backup);
    }
    try{
      writeFileSync(join(scratch,'output/.generated-by-spitzli'),'Generated sources. Edit the Protobuf contract instead.\n');
      renameSync(join(scratch,'output'),dest);
    }catch(error){if(existsSync(backup))renameSync(backup,dest);throw error}
    console.log("Generated Protobuf-ES bindings in "+dest);
  }finally{rmSync(scratch,{recursive:true,force:true})}
}
function vendor(path:string){
  const area=join(path,'.spitzli');
  if(existsSync(area)&&realpathSync(area)!==area)throw Error('Use a regular .spitzli directory');
  const dst=join(path,'.spitzli/ui');
  mkdirSync(dst,{recursive:true});
  for(const name of ['src','package.json'])cpSync(join(root,'packages/ui',name),join(dst,name),{recursive:true});
  cpSync(join(root,'LICENSES/Apache-2.0.txt'),join(dst,'LICENSE'));
  save(join(path,'.spitzli/sdk.json'),json(join(root,'sdk/version.json')));
}
if(action==='create'){
  if(!slug||!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug)||slug.length>55||existsSync(project))throw Error("Choose a new lowercase plugin directory");
  const dir=mkdtempSync(join(dirname(project),'.spitzli-create-'));
  try{
    const template=join(root,'examples/ui-only-plugin');
    for(const name of ['src','vite.config.ts','tsconfig.json','build.ts','.gitignore','plugin.test.ts','isolated-page.ts'])cpSync(join(template,name),join(dir,name),{recursive:true});
    const pkg=json(join(template,'package.json'));
    pkg.name=slug;
    pkg.version='0.1.0';
    const release=join(root,'tools/plugin-release');
    const github=join(dir,'.github');
    mkdirSync(join(github,'workflows'),{recursive:true});
    cpSync(join(release,'release.yml'),join(github,'workflows/release.yml'));
    for(const file of ['release.mjs','versions.py'])cpSync(join(release,file),join(github,file));
    (pkg.dependencies as Record<string,string>)['@spitzli/ui']='file:./.spitzli/ui';
    save(join(dir,'package.json'),pkg);
    save(join(dir,'plugin.json'),{id:"local."+slug,contribution:slug,title:slug.replaceAll('-',' '),version:'0.1.0'});
    vendor(dir);
    writeFileSync(join(dir,'.gitignore'),'\n/node_modules/\n/.env*\n',{flag:'a'});
    writeFileSync(join(dir,'README.md'),'# '+slug+'\n\nRun `spitzli plugin dev` with Bun 1.4.3. Edit `src/routes/+page.svelte`. Use `spitzli plugin test` and `spitzli plugin build` before reviewing the artifacts under `dist/`. The standalone UI uses synthetic data. The deployed page receives the authorized project from the frame bridge. Do not include credentials.\n\nFor releases, commit the generated Bun lockfile and UI sources. Use Conventional Commits. Dispatch Semantic plugin release on main to preview the changelog. Update package.json and plugin.json together in a PR, then dispatch again with publish enabled and the reviewed version without a v prefix.\n');
    if(existsSync(project))throw Error("Destination exists");
    renameSync(dir,project);
  }finally{rmSync(dir,{recursive:true,force:true})}
}else if(action==='validate'){
  const file=join(project,'dist/manifest.json');
  const hash=createHash('sha256').update(readFileSync(file)).digest('hex');
  const registry=loadUiPlugins({origin:'http://localhost:4102',releases:[{manifest:'manifest.json',sha256:hash,projects:['42']}]},dirname(file),'http://127.0.0.1:4101');
  const spec=json(join(project,'plugin.json'));
  const manifest=json(file);
  const page=(manifest.contributions as Record<string,unknown>[])[0];
  if(!registry||spec.id!==manifest.id||spec.version!==manifest.version||spec.title!==page?.title||spec.contribution!==page?.id)throw Error('Release differs from plugin.json');
  console.log('Verified '+basename(project)+' · manifest SHA-256 '+hash);
}else if(action==='update'){
  if(!existsSync(join(project,'plugin.json')))throw Error('Missing plugin.json');
  const pkg=json(join(project,'package.json'));
  const dev=(pkg.devDependencies??={}) as Record<string,string>;
  const ids=new Set(Object.entries(dev).filter(([,v])=>v.startsWith("file:./.spitzli/providers/")).map(([id])=>id.slice(9)));
  for(const id of slug?.split(",")??[])ids.add(id);
  const known=json(join(root,"packages/providers/catalog.json"));
  for(const id of ids)if(!Object.hasOwn(known,id))throw Error("Unknown provider SDK "+id);
  vendor(project);
  if(ids.size){
    const dependencies=json(join(root,"package.json")).devDependencies as Record<string,string>;
    for(const name of ["@bufbuild/protobuf","@connectrpc/connect","@connectrpc/connect-web"])dev[name]??=dependencies[name]!;
    for(const id of ids){
      const dst=".spitzli/providers/"+id;
      const src=join(root,"packages/providers",id);
      const files=json(join(src,"package.json")).files as string[];
      for(const file of ["package.json",...files])cpSync(join(src,file),join(project,dst,file),{recursive:true});
      dev["@spitzli/"+id]="file:./"+dst;
    }
    save(join(project,"package.json"),pkg);
  }
}else if(action==='generate'||action==='project-sdk'){
  const generate=action==="project-sdk"?projectSdk:async()=>console.log("SDK files updated:",(await regenerate(root)).changed.length);
  if(slug!=="watch")await generate();
  else{
    let dirty=false,busy=false;
    const run=async()=>{
      dirty=true;
      if(busy)return;
      busy=true;
      try{while(dirty){dirty=false;try{await generate()}catch(error){console.error(error instanceof Error?error.message:"Generation failed")}}}
      finally{busy=false}
    };
    const watcher=watch(action==="project-sdk"?[join(project,"proto"),join(project,"buf.yaml"),join(project,"buf.lock")]:[join(root,"contracts"),join(root,"buf.yaml")],{ignoreInitial:true,followSymlinks:false,awaitWriteFinish:{stabilityThreshold:150,pollInterval:50}});
    watcher.on('all',(_,path)=>{if(/(\.proto|buf\.(yaml|lock)|requests\.json)$/.test(path))void run()});
    watcher.on('ready',()=>{console.log('Watching plugin contracts');void run()});
  }
}else throw Error("Unknown project operation");
