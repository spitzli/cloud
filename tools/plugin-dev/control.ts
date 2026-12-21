import {once} from "node:events";
import {chmodSync, lstatSync, realpathSync, unlinkSync} from "node:fs";
import {createServer} from "node:net";
import {dirname, isAbsolute} from "node:path";

type Request = { action: "status" | "reset" | "stop"; plugin?: string; scenario?: string };
type Result = { ok: boolean; error?: string };

function parse(line:string):Request {
  if(line.indexOf("\n")!==line.length-1)throw Error();
  const x:unknown = JSON.parse(line);
  if(!x || typeof x!=="object" || Array.isArray(x))throw Error();
  const r=x as Record<string,unknown>;
  if(Object.keys(r).some(k=>!["action","plugin","scenario"].includes(k))
    || (r.action!=="status" && r.action!=="reset" && r.action!=="stop")
    || (r.plugin!==undefined && (typeof r.plugin!=="string" || !r.plugin))
    || (r.scenario!==undefined && (r.action!=="reset" || typeof r.scenario!=="string" || !r.scenario))
    || (r.action==="stop" && r.plugin!==undefined))throw Error();
  return {action:r.action,plugin:r.plugin,scenario:r.scenario};
}

// Local CLI control belongs in a private Unix socket, never in the browser API.
// The launcher creates the owner-only directory and handles stale state.
export async function controlSocket(path:string,handle:(request:Request)=>Promise<Result>,stop:()=>void){
  const dir=dirname(path);
  const parent=lstatSync(dir);
  if(!isAbsolute(path)||!parent.isDirectory()||realpathSync(dir)!==dir||
      parent.uid!==process.getuid?.()||(parent.mode&0o077)!==0||Buffer.byteLength(path)>103)
    throw Error("Use a short absolute socket path in a private directory owned by this user.");
  if(lstatSync(path,{throwIfNoEntry:false}))throw Error("CLI control socket path is already occupied.");
  const server=createServer({allowHalfOpen:true},socket=>{
    let line="";
    let done=false;
    socket.setEncoding("utf8");
    socket.setTimeout(5000,()=>socket.destroy());
    socket.on("error",()=>socket.destroy());
    socket.on("end",()=>{if(!done)socket.destroy()});
    socket.on("data",(data:string)=>{
      if(done)return;
      line+=data;
      if(Buffer.byteLength(line)>4096){done=true;socket.end('{"ok":false,"error":"Request too large"}\n');return}
      if(!line.includes("\n"))return;
      done=true;
      socket.setTimeout(0);
      let command:Request;
      try{command=parse(line)}
      catch{socket.end('{"ok":false,"error":"Invalid request"}\n');return}
      void handle(command).then(result=>{
        socket.end(JSON.stringify(result)+"\n",()=>{
          if(command.action==="stop" && result.ok)stop();
        });
      }).catch(()=>socket.end('{"ok":false,"error":"Sandbox operation failed"}\n'));
    });
  });
  server.listen(path);
  await once(server,"listening");
  chmodSync(path,0o600);
  const file=lstatSync(path);
  return ()=>{
    server.close();
    const current=lstatSync(path,{throwIfNoEntry:false});
    if(current?.isSocket()&&current.ino===file.ino&&current.dev===file.dev)unlinkSync(path);
  };
}
