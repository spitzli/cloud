// Submit only explicitly marked probes. Never repopulate secrets from a response.
function installConnectionTests(){
  for(const button of document.querySelectorAll<HTMLButtonElement>("button[data-connection-test]")){
    const form=button.form;
    if(!form || new URL(form.action).origin!==location.origin)continue;
    const message=document.createElement("p");
    message.className="notice";
    message.setAttribute("role","status");
    form.append(message);
    let version=0;
    form.addEventListener("input",()=>{version++;message.textContent=""});
    form.addEventListener("submit",event=>{
      void (async()=>{
      if(event.submitter!==button)return;
      event.preventDefault();
      const seq=++version;
      const fields=new URLSearchParams();
      for(const [key,value] of new FormData(form,button))if(typeof value==="string")fields.append(key,value);
      button.disabled=true;
      message.textContent=button.dataset.loading!;
      try {
        const response=await fetch(form.action,{method:"POST",body:fields,credentials:"same-origin",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(20000)});
        const doc=new DOMParser().parseFromString(await response.text(),"text/html");
        if(seq===version)message.textContent=doc.querySelector(response.ok?"main [role=status]":"main [role=alert]")?.textContent || button.dataset.failure!;
      } catch {
        if(seq===version)message.textContent=button.dataset.failure!;
      } finally {button.disabled=false}
      })();
    });
  }
}
export const connectionTestScript=";("+installConnectionTests.toString()+")();";
