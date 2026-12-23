import type { ConsoleConfig, Fetch } from "../console/auth.js";
import { escaping as e, providerMark } from "../console/view.js";
import { gettext } from "./stripe-gettext.js";
import { nativeInventory, type NativeRow } from "./native-panels.js";

const glyphs = {
  vm: "M4 4h16v6H4zM4 14h16v6H4zM7 7h1m-1 10h1",
  invoice: "M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21V3Zm4 5h6m-6 4h4",
};
type Row = { title:string; copy:string; path:string; icon:NativeRow["icon"]; label:string; status?:string };
function row(item:Row) {
  const image = item.icon === "invoice" || item.icon === "vm"
    ? `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${glyphs[item.icon]}"/></svg>`
    : providerMark(item.icon);
  return `<a class="provider-row" href="${e(item.path)}">
    <span class="provider-glyph">${image}</span>
    <span class="provider-copy"><strong>${e(item.title)}</strong><small>${e(item.copy)}</small></span>
    ${item.status?`<span class="bill-state">${e(item.status)}</span>`:""}
    <span class="provider-target">${e(item.label)} <span aria-hidden="true">→</span></span></a>`;
}
export async function inventory(config:ConsoleConfig, fetcher:Fetch, token:string, allowed?:(path:string)=>boolean) {
  const managed=config.providerSettings?[]:config.managedServices??[];
  const native = await nativeInventory(config, fetcher, token, allowed);
  const finance = native.filter(item => item.group === "finance");
  const services: Row[] = native.filter(item => item.group === "services");
  if(managed.includes("dedicated-vm")) services.push({title:"Dedicated VM",icon:"vm",copy:gettext("Provision and update dedicated customer instances"),path:"/instances",label:gettext("Instances")});
  if(managed.includes("hetzner")) services.push({title:"Hetzner Cloud",icon:"hetzner",copy:gettext("Compute and server profiles for virtual machines"),path:"/offerings",label:gettext("Offerings")});
  if(managed.includes("cloudflare")) services.push({title:"Cloudflare",icon:"cloudflare",copy:gettext("DNS records and addresses for customer instances"),path:"/instances",label:gettext("Instances")});
  return `<section class="provider-list"><h2>${gettext("Billing and payments")}</h2>${finance.map(row).join("")}</section>
  ${services.length?`<section class="provider-list"><h2>${gettext("Infrastructure and identity")}</h2>
  ${services.map(row).join("")}</section>`:""}`;
}
