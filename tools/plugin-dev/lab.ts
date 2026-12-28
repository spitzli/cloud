import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
import {once} from "node:events";
import {resolve} from "node:path";
import {root} from "./watch.js";

// Keep the frontend in its own process. Forward only variables needed to run local tooling.
export async function startLab(origin:string,port:number|undefined,example:string|undefined,onExit:()=>void,project?:string){
  const cwd=project??resolve(root,"apps/console/ui");
  if(!existsSync(resolve(cwd,"package.json"))) throw Error("The lab requires a SvelteKit project with a package.json.");
  // Let Vite choose and bind its own port. Only the child that owns the
  // listener can report its address on this private channel.
  const child=spawn("bun",["--no-env-file",resolve(import.meta.dirname,"lab-server.ts"),
    project?"project":"lab",...(port===undefined?[]:[String(port)])],{
    cwd,env:{PATH:process.env.PATH,HOME:process.env.HOME,VITE_PLUGIN_EXAMPLE:example,VITE_PLUGIN_WATCH:"1",VITE_PLUGIN_ORIGIN:origin},
    stdio:["ignore","inherit","inherit","ipc"],detached:process.platform!=="win32",
  });
  let closing=false;
  // Stop only our own process group, including any tool subprocesses.
  const stop=()=>{
    if(closing)return;
    closing=true;
    if(child.pid && process.platform!=="win32"){
      try{process.kill(-child.pid,"SIGTERM")}
      catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")throw error}
    }else child.kill("SIGTERM");
  };
  let started=false;
  const exit=once(child,"exit").then(()=>{
    process.off("exit",stop);
    if(!closing && started)onExit();
    return undefined;
  });
  process.once("exit",stop);
  try{
    const ready=once(child,"message",{signal:AbortSignal.timeout(30000)});
    const message=await Promise.race([exit,ready]);
    const actual:unknown=message?.[0];
    if(typeof actual!=="number"||!Number.isInteger(actual)||actual<1||actual>65535||
       (port!==undefined&&actual!==port)||child.exitCode!==null||child.signalCode){
      throw Error("Could not start the UI lab. Check the Vite log or select --ui-port.");
    }
    started=true;
    return {origin:"http://127.0.0.1:"+actual,stop};
  }catch(error){stop();throw error}
}
