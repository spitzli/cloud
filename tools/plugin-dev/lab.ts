import {spawn} from "node:child_process";
import {createServer} from "node:net";
import {existsSync} from "node:fs";
import {once} from "node:events";
import {resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {root} from "./watch.js";

// Keep the frontend in its own process. Forward only variables needed to run local tooling.
export async function startLab(origin:string,port:number,example:string|undefined,onExit:()=>void,project?:string){
  const cwd=project??resolve(root,"apps/console/ui");
  const config=project?[]:["--config","vite.lab.ts"];
  if(!existsSync(resolve(cwd,"package.json"))) throw Error("The lab requires a SvelteKit project with a package.json.");
  // External projects have no /__lab-ready marker, so check the port before
  // spawning the CLI as well as asking Vite to enforce its own strict port.
  if(project){
    const reservation=createServer();
    reservation.listen(port,"127.0.0.1");
    await once(reservation,"listening");
    await new Promise<void>(done=>reservation.close(()=>done()));
  }
  const child=spawn("bun",["--no-env-file","x","--bun","--no-install","vite","dev",...config,"--host","127.0.0.1","--port",String(port),"--strictPort"],{
    cwd,env:{PATH:process.env.PATH,HOME:process.env.HOME,VITE_PLUGIN_EXAMPLE:example,VITE_PLUGIN_WATCH:"1",VITE_PLUGIN_ORIGIN:origin},
    stdio:["ignore","inherit","inherit"],detached:process.platform!=="win32",
  });
  let closing=false;
  // Bun x and Vite may be separate processes. Stop only our own process group.
  const stop=()=>{
    if(closing)return;
    closing=true;
    if(child.pid && process.platform!=="win32"){
      try{process.kill(-child.pid,"SIGTERM")}
      catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")throw error}
    }else child.kill("SIGTERM");
  };
  const exit=once(child,"exit").then(()=>{
    process.off("exit",stop);
    if(!closing){stop();onExit()}
    return false;
  });
  process.once("exit",stop);
  const url="http://127.0.0.1:"+port+(project?"/":"/__lab-ready");
  try{
    // Do not mistake an unrelated server on an occupied port for our preview.
    const ready=async()=>{
      const end=Date.now()+30000;
      while(!closing&&Date.now()<end){
        try {
          const res=await fetch(url,{signal:AbortSignal.timeout(6000),redirect:"error"});
          if(res.ok){
            const marker=await res.text();
            if(project ? marker.length>0 : marker===origin)return true;
          }
        }catch{ /* Vite is starting. */ }
        await delay(150);
      }
      return false;
    };
    if(!await Promise.race([exit,ready()]))throw Error("Could not start the UI lab. Check the Vite log or select --ui-port.");
    return stop;
  }catch(error){stop();throw error}
}
