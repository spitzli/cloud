import Ajv from "ajv/dist/2020.js";
import standalone from "ajv/dist/standalone/index.js";
import {readFileSync} from "node:fs";

// Emit static ESM at generation time. Browser hosts never need eval or a schema compiler.
export function validators(put) {
  const ajv=new Ajv({strict:false,ownProperties:true,validateFormats:false,code:{source:true,esm:true}});
  const {actions}=JSON.parse(readFileSync("contracts/spitzli/billing/v1/requests.json"),(_,item)=>{
    if (item?.type==="integer" && item.format) {
      const maxima={uint16:65535,uint32:4294967295,uint64:Number.MAX_SAFE_INTEGER,int64:Number.MAX_SAFE_INTEGER};
      if (!Object.hasOwn(maxima,item.format))throw Error("Unknown integer format "+item.format);
      item.minimum=Math.max(item.minimum??-Infinity,item.format==="int64"?Number.MIN_SAFE_INTEGER:0);
      item.maximum=Math.min(item.maximum??Infinity,maxima[item.format]);
    }
    return item;
  });
  for(const [id,schema] of Object.entries(actions))ajv.addSchema(schema,id);
  const output=standalone(ajv);
  if(/\brequire\(/.test(output))throw Error("Unexpected runtime dependency in standalone validator");
  const file="packages/sandbox/src/validators";
  put(file+".js","// Generated with Ajv standalone.\n"+output+"\n");
  put(file+".d.ts",Object.keys(actions).map(id=>"export declare function "+id+"(value: unknown): boolean;").join("\n")+"\n");
}
