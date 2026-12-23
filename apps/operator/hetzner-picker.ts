import type { ServerType } from "./hetzner-catalog.js";

// Serialized as a same-origin browser asset. No provider credentials or network access to Hetzner.
function installPickers() {
  const group = document.querySelector<HTMLElement>("[data-profile-list]");
  const template = group?.querySelector<HTMLFieldSetElement>("[data-profile-draft]");
  const add = group?.querySelector<HTMLButtonElement>("[data-add-profile]");
  const defaults = document.querySelector<HTMLSelectElement>('select[name="default_profile"]');
  template?.remove();
  const fields = document.querySelectorAll<HTMLElement>("[data-server-picker]");
  if (!fields.length) return;
  let rows: ServerType[] | undefined;
  let failed = false;
  const refresh = new Set<() => void>();
  function attach(field:HTMLElement) {
    const input = field.querySelector("input")!;
    const list = field.querySelector<HTMLElement>('[role="listbox"]')!;
    const note = field.querySelector("small")!;
    const toggle = field.querySelector("button")!;
    const site = field.closest(".infra-grid")!.querySelector("select")!;
    const labels = field.dataset;
    let active = -1;
    let query = "";
    let options: ServerType[] = [];
    const available = (row:ServerType) => row.available.includes(site.value);
    const arch = (row:ServerType) => row.architecture==="arm"?"ARM64":row.architecture==="x86"?"x86-64":row.architecture;
    const capacity = (row:ServerType) => row.deprecated.includes(site.value) ? labels.deprecated! :
      available(row) ? labels.available! : labels.unavailable!;
    const specs = (row:ServerType) => arch(row)+" · "+row.cores+" vCPU · "+row.memory+" GB RAM · "+row.disk+" GB";
    const close = () => {
      list.hidden = true;
      input.setAttribute("aria-expanded","false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    };
    const choose = (index:number) => {
      const row = options[index];
      if (!row) return;
      input.value = row.name;
      input.focus();
      query = "";
      close();
      input.dispatchEvent(new Event("change",{bubbles:true}));
      render();
    };
    const render = () => {
      const local = (rows ?? []).filter(row=>row.sites.includes(site.value))
        .sort((a,b)=>Number(available(b))-Number(available(a))
          || Number(b.recommended.includes(site.value))-Number(a.recommended.includes(site.value))
          || a.name.localeCompare(b.name,"en",{numeric:true}));
      const current = local.find(row=>row.name === input.value.trim().toLowerCase());
      const hint = current && labels.architectures && !labels.architectures.split(",").includes(current.architecture)
        ? labels.incompatible : "";
      note.textContent = failed ? labels.failure! : !rows ? labels.loading! : current ?
        [specs(current),capacity(current),hint].filter(Boolean).join(" · ") :
        input.value.trim() ? labels.unknown! : labels.available!+" · "+local.filter(available).length;
      note.classList.toggle("capacity-warning", !!rows && !!input.value.trim() && (!current || !available(current) || !!hint));
      if (list.hidden) return;
      options = local.filter(row=>(row.name+" "+specs(row)+" "+(row.architecture==="x86"?"amd64":"")).toLowerCase().includes(query));
      list.replaceChildren();
      input.removeAttribute("aria-activedescendant");
      active = -1;
      if (!options.length) {
        const empty = document.createElement("div");
        empty.textContent = failed ? labels.failure! : rows ? labels.empty! : labels.loading!;
        list.append(empty);
      }
      options.forEach((row,index)=>{
        const option = document.createElement("div");
        option.id = list.id+"-"+index;
        option.setAttribute("role","option");
        option.setAttribute("aria-selected","false");
        const name = document.createElement("strong");
        name.textContent = row.name;
        const tag = document.createElement("span");
        tag.textContent = capacity(row);
        tag.className = available(row) ? "capacity-ready" : "capacity-warning";
        const detail = document.createElement("small");
        detail.textContent = specs(row);
        option.append(name,tag,detail);
        option.addEventListener("mousedown",event=>event.preventDefault());
        option.addEventListener("click",()=>choose(index));
        list.append(option);
      });
    };
    const open = () => {
      list.hidden = false;
      input.setAttribute("aria-expanded","true");
      render();
    };
    toggle.hidden = false;
    note.hidden = false;
    input.setAttribute("role","combobox");
    input.setAttribute("aria-autocomplete","list");
    input.setAttribute("aria-controls",list.id);
    close();
    input.addEventListener("focus",()=>{query="";input.select();open()});
    input.addEventListener("click",()=>{if(list.hidden){query="";open()}});
    input.addEventListener("input",()=>{query=input.value.trim().toLowerCase();open()});
    toggle.addEventListener("mousedown",event=>event.preventDefault());
    toggle.addEventListener("click",()=>{
      if (!list.hidden) return close();
      query="";input.focus();open();
    });
    field.addEventListener("focusout",event=>{
      if (!(event.relatedTarget instanceof Node && field.contains(event.relatedTarget))) close();
    });
    site.addEventListener("change",()=>{query="";close();render()});
    input.addEventListener("keydown",event=>{
      if(event.key==="Escape"){close();return}
      if(event.key==="Enter"&&!list.hidden&&active>=0){event.preventDefault();choose(active);return}
      if(event.key!=="ArrowDown"&&event.key!=="ArrowUp")return;
      event.preventDefault();
      if(list.hidden){query="";open()}
      if(!options.length)return;
      active=event.key==="ArrowDown"?(active+1)%options.length:active<=0?options.length-1:active-1;
      Array.from(list.children).forEach((node,index)=>node.setAttribute("aria-selected",String(index===active)));
      const selected=list.children[active]!;
      input.setAttribute("aria-activedescendant",selected.id);
      selected.scrollIntoView({block:"nearest"});
    });
    refresh.add(render);
    render();
    return () => refresh.delete(render);
  }
  fields.forEach(attach);
  if (group && template && defaults && add) {
    const original = new Set(Array.from(defaults.options, o=>o.value));
    const fallback = defaults.value;
    const drafts = new Map<HTMLInputElement,HTMLOptionElement>();
    let serial = 0;
    function sync() {
      const selected = defaults!.selectedOptions[0];
      const names = new Set(original);
      // Reserve confirmed names first so a conflict always points to a visible editor.
      const confirmed = (input: HTMLInputElement) => Number(input.closest<HTMLElement>("[data-profile-editor]")!.hidden);
      for (const [input,option] of [...drafts].sort(([a],[b]) => confirmed(b) - confirmed(a))) {
        const name = input.value;
        const duplicate = names.has(name) || name==="constructor" || name==="prototype";
        input.setCustomValidity(duplicate ? group!.dataset.duplicate! : "");
        if (!name || !input.validity.valid) {
          option.remove();
          continue;
        }
        names.add(name);
        option.value = name;
        option.textContent = name;
        if(!option.isConnected) defaults!.append(option);
      }
      if(selected?.isConnected) selected.selected = true;
      else defaults!.value = fallback;
      add!.hidden = !!group!.querySelector("[data-profile-editor]:not([hidden])");
      add!.disabled = original.size + drafts.size >= Number(group!.dataset.limit);
    }
    add.hidden = false;
    add.addEventListener("click",()=>{
      const row = template.cloneNode(true) as HTMLFieldSetElement;
      const prefix = "new."+serial++;
      const name = row.querySelector<HTMLInputElement>("[data-profile-name]")!;
      for(const field of row.querySelectorAll<HTMLElement>("[name],[id],[for],[aria-describedby]")) {
        for(const attr of ["name","id","for","aria-describedby"]) {
          const value = field.getAttribute(attr);
          if(value)field.setAttribute(attr,value.replace("new.",prefix+"."));
        }
      }
      name.name = prefix+".name";
      name.required = true;
      const type = row.querySelector<HTMLInputElement>("[data-server-picker] input")!;
      type.required = true;
      const editor = row.querySelector<HTMLElement>("[data-profile-editor]")!;
      const summary = row.querySelector<HTMLElement>("[data-profile-summary]")!;
      const confirm = row.querySelector<HTMLButtonElement>("[data-confirm-profile]")!;
      const edit = row.querySelector<HTMLButtonElement>("[data-edit-profile]")!;
      const legend = row.querySelector("legend")!;
      const title = legend.textContent;
      confirm.hidden = false;
      confirm.addEventListener("click", () => {
        sync();
        if (!name.reportValidity() || !type.reportValidity()) return;
        const values = Array.from(row.querySelectorAll("select"), select => select.value);
        legend.textContent = name.value;
        summary.textContent = [type.value, ...values, group.dataset.pending].join(" · ");
        editor.hidden = true;
        summary.hidden = false;
        edit.hidden = false;
        confirm.hidden = true;
        sync();
        edit.focus();
      });
      edit.addEventListener("click", () => {
        legend.textContent = title;
        summary.hidden = true;
        editor.hidden = false;
        edit.hidden = true;
        confirm.hidden = false;
        sync();
        confirm.textContent = group.dataset.update!;
        name.focus();
      });
      drafts.set(name,document.createElement("option"));
      name.addEventListener("input",sync);
      const remove = row.querySelector<HTMLButtonElement>("[data-remove-profile]")!;
      remove.hidden = false;
      remove.addEventListener("click",()=>{
        const option=drafts.get(name)!;
        if(option.selected)defaults.value=fallback;
        option.remove();
        drafts.delete(name);
        detach();
        row.remove();
        sync();
        add.focus();
      });
      add.before(row);
      const detach=attach(row.querySelector<HTMLElement>("[data-server-picker]")!);
      sync();
      name.focus();
    });
  }
  fetch("server-types.json",{credentials:"same-origin",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(10000)})
    .then(async response=>{
      if(!response.ok)throw new Error();
      const result=await response.json() as {items:ServerType[]};
      if(!Array.isArray(result.items))throw new Error();
      rows=result.items;
    }).catch(()=>{failed=true}).finally(()=>refresh.forEach(render=>render()));
}
export const pickerScript = "("+installPickers.toString()+")();";
