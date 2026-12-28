import {test,expect} from "bun:test";
import {createConnection} from "node:net";
import {once} from "node:events";
import {mkdtempSync, lstatSync, chmodSync, rmSync, writeFileSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {rejects} from "node:assert/strict";
import {controlSocket} from "./control.js";

async function request(path:string,line:string):Promise<unknown>{
  const socket=createConnection(path);
  const chunks:string[]=[];
  socket.setEncoding("utf8");
  socket.on("data",(chunk:string)=>chunks.push(chunk));
  const result=once(socket,"end",{signal:AbortSignal.timeout(3000)});
  socket.end(line+"\n");
  try{
    await result;
    return JSON.parse(chunks.join("")) as unknown;
  }finally{socket.destroy()}
}

test("CLI uses a private, bounded Unix channel with no browser stop operation",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"lab-"));
  const path=join(directory,"run.sock");
  const stopped=Promise.withResolvers<void>();
  let close:(()=>void)|undefined;
  const calls:string[]=[];
  async function start(){
    return controlSocket(path,command=>{
      calls.push(command.action);
      return Promise.resolve({ok:true});
    },stopped.resolve);
  }
  try{
    chmodSync(directory,0o755);
    await rejects(start(),/private directory/);
    chmodSync(directory,0o700);
    writeFileSync(path,"keep");
    await rejects(start(),/occupied/);
    expect(readFileSync(path,"utf8")).toBe("keep");
    rmSync(path);
    close=await start();
    expect(lstatSync(path).mode&0o777).toBe(0o600);
    for(const text of ['{"action":"stop"}\n{"action":"status"}','{"action":"stop"}\n','{"action":"bogus"}','{"action":"stop","other":true}',"x".repeat(4097),'{"action":"reset","scenario":true}',"{"]){
      expect(await request(path,text)).toMatchObject({ok:false});
    }
    for(const action of ["status","reset","stop"]){
      expect(await request(path,JSON.stringify({action}))).toEqual({ok:true});
    }
    await stopped.promise;
    expect(calls).toEqual(["status","reset","stop"]);
  }finally{close?.();rmSync(directory,{recursive:true,force:true})}
});
