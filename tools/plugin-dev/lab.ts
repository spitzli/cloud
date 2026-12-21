import {spawn} from "node:child_process";
import {once} from "node:events";
import {resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {root} from "./watch.js";

// Keep the frontend in its own process. Forward only variables needed to run local tooling.
export async function startLab(origin:string,port:number,example:string|undefined,onExit:()=>void){
  const cwd=resolve(root,"apps/console/ui");
  const child=spawn(process.execPath,["node_modules/vite/bin/vite.js","dev","--config","vite.lab.ts","--host","127.0.0.1","--port",String(port),"--strictPort"],{
    cwd,env:{PATH:process.env.PATH,HOME:process.env.HOME,VITE_PLUGIN_EXAMPLE:example,VITE_PLUGIN_WATCH:"1",VITE_PLUGIN_ORIGIN:origin},
    stdio:["ignore","inherit","inherit"],
  });
  let closing=false;
  const stop=()=>{closing=true;child.kill("SIGTERM")};
  const exit=once(child,"exit").then(()=>{
    if(!closing)onExit();
    return false;
  });
  process.once("exit",stop);
  const url="http://127.0.0.1:"+port+"/__lab-ready";
  try{
    // Do not mistake an unrelated server on an occupied port for our preview.
    const ready=async()=>{
      const end=Date.now()+30000;
      while(!closing&&Date.now()<end){
        try {
          const res=await fetch(url,{signal:AbortSignal.timeout(6000),redirect:"error"});
          if(res.ok&&(await res.text())===origin)return true;
        }catch{ /* Vite is starting. */ }
        await delay(150);
      }
      return false;
    };
    if(!await Promise.race([exit,ready()]))throw Error("Could not start the UI lab. Check the Vite log or select --ui-port.");
    return stop;
  }catch(error){stop();throw error}
}
