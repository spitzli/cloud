import type {Kind} from "./watch.js";

export type Draft={method:string;input:string;search:string;target:string;scroll:number;expanded:boolean;focus:boolean};
type Update={phase:"ready"|"building"|"error";revision:number;kind:Kind;message:string};
// Transfer edits to the next module in memory. Never persist request bodies or replay a write.
export function live(prefix:string,snapshot:()=>Draft,dispose:()=>void,refresh:()=>void,labels:Record<"ready"|"building"|"error"|"offline",string>){
  if(!document.body.hasAttribute("data-watch"))return;
  const banner=document.getElementById("live")!;
  banner.hidden=false;
  const link=document.getElementById("lab-link") as HTMLAnchorElement;
  const ui=document.body.dataset.ui;
  if(ui){link.href=ui;link.hidden=false}
  const indicator=document.getElementById("watch-state")!;
  const stream=new EventSource(prefix+"/__watch");
  let revision:number|undefined;
  let disconnected=false;
  let ticket=0;
  const close=()=>{stream.close();window.removeEventListener("pagehide",close)};
  window.addEventListener("pagehide",close);
  stream.onerror=()=>{disconnected=true;indicator.textContent=labels.offline};
  stream.onmessage=(event:MessageEvent<string>)=>{
    const change=JSON.parse(event.data) as Update;
    const current=++ticket;
    indicator.textContent=labels[change.phase];
    banner.dataset.phase=change.phase;
    if(change.phase!=="ready")return;
    const first=revision===undefined;
    const changed=revision!==change.revision;
    revision=change.revision;
    if(!first&&changed&&(change.kind==="panel"||change.kind==="sdk")){
      void (async()=>{
        const html=await fetch("/",{cache:"no-store"});
        if(!html.ok)throw Error();
        const page=new DOMParser().parseFromString(await html.text(),"text/html");
        const style=page.querySelector("style");
        const old=document.querySelector("style");
        const script=page.querySelector("script[src='/panel.js']");
        if(!style||!old||!script||!page.getElementById("method"))throw Error();
        const moduleUrl="/panel.js?hmr="+change.revision;
        const next=await import(moduleUrl) as {mount:(draft:Draft)=>void};
        if(ticket!==current)return;
        const saved=snapshot();
        const previous=document.body;
        script.remove();
        old.replaceWith(style);
        previous.replaceWith(page.body);
        try{
          next.mount(saved);
        }catch(error){
          style.replaceWith(old);
          document.body.replaceWith(previous);
          throw error;
        }
        close();
        dispose();
      })().catch(()=>{
        if(ticket===current){indicator.textContent=labels.error;banner.dataset.phase="error"}
      });
    }else if(disconnected||(!first&&changed))refresh();
    disconnected=false;
  };
}
