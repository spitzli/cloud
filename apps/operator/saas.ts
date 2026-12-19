import { formatNumber, t } from "../console/i18n.js";
import type { Fetch } from "../console/auth.js";
import { confirmation, escaping as e, help, helpHeading } from "../console/view.js";
import type { Offering } from "./offerings.js";

type Plan = { engine: string; runner?: string; plugins: Record<string, string> };
type Snapshot = {
  revision: number; namedStaff: boolean; managed: boolean; active: string | null;
  plans: Record<string, Plan>; fallbackSpec?: Plan;
};
type Session = { accessToken: string; csrf: string };
const pinPattern = /^[a-f0-9]{64}$/;
function messages(): Record<number, string> {
  return {
    400: t("invalidPlan"),
    401: t("staffSignInRequired"),
    403: t("staffPlanRequired"),
    409: t("planMismatch"),
    412: t("planChanged"),
    503: t("planUnavailable"),
  };
}

function offeringLink(offering: Offering) {
  return `<a href="/offerings#offering-${e(offering.id)}">${e(offering.name)}</a>`;
}

function card(snapshot: Snapshot, offerings: Offering[] | undefined, csrf: string) {
  const { active, managed, plans, revision } = snapshot;
  const current = active ? plans[active] ?? snapshot.fallbackSpec : undefined;
  const selected = offerings?.find(item => item.saasMode);
  const short = (pin: string) => pin.slice(0, 12);
  const planInfo = (pin: string, plan?: Plan) =>
    `<code title="${e(pin)}">${e(short(pin))}</code>${plan ? ` · ${e(plan.engine)} · Runner ${e(plan.runner ?? "default")}` : ""}`;
  function action(pin?: string, links = "") {
    if (snapshot.namedStaff !== true) return "";
    const label = pin ? t("activatePlan") : t("disablePlan");
    const message = pin
      ? t("confirmActivatePlan", { pin: short(pin) })
      : t("confirmDisablePlan");
    return confirmation(label, message, `<form method="post" action="/setup#saas">
      <input type="hidden" name="csrf" value="${e(csrf)}">
      <input type="hidden" name="revision" value="${e(revision)}">
      ${pin ? `<input type="hidden" name="pin" value="${e(pin)}">` : ""}
      ${links}
      <button type="submit" name="action" value="${pin ? "saasActivate" : "saasDisable"}">${label}</button></form>`);
  }

  const references = (pin: string) => {
    const matches = offerings?.flatMap(offering => offering.revisions
      .filter(item => item.plan === pin)
      .map(item => ({ offering, revision: item.revision, active: item.revision === offering.activeRevision })));
    const targets = matches?.filter(item => item.active).map(item => offeringLink(item.offering));
    const links = targets?.length ? targets.join(", ")
      : `${matches ? `${t("planUnused")} ` : ""}<a href="/offerings">${t("checkOfferings")}</a>`;
    const list = matches?.map(item =>
      `${offeringLink(item.offering)} · Revision ${formatNumber(item.revision)}${item.active ? ` ${t("activeDetail")}` : ""}`).join("<br>");
    return { links, text: list || (matches ? t("noOfferingRevision") : t("unknownAssignment")) };
  };
  const staged = Object.entries(plans).filter(([pin]) => !managed || pin !== active).map(([pin, plan]) => {
    const { links, text } = references(pin);
    return `<li>${planInfo(pin, plan)}<br>${text}${action(pin, `<p>${links}</p>`)}</li>`;
  });
  return `<dl>
    <dt>${t("management")} ${help(t("management"), t("planManagementHelp"))}</dt>
    <dd>${managed ? t("managed") : t("unmanagedConfigurationFile")}</dd>
    <dt>${t("activePlan")} ${help(t("activePlan"), t("planPinHelp"))}</dt>
    <dd>${active ? planInfo(active, current) : t("noActivePlan")}${current ? `<br>Plugins: ${Object.keys(current.plugins).map(e).join(", ") || t("noPlugins")}` : ""}</dd>
    <dt>${t("saasOffering")}</dt><dd>${selected ? offeringLink(selected) : offerings ? t("noOffering") : t("offeringsUnavailable")}</dd>
  </dl>
  ${active && offerings && !selected?.activeRevision ? `<p class="warning">${t("legacyInstallationHint")} ${references(active).links}</p>` : ""}
  ${!snapshot.namedStaff ? `<p class="notice">${messages()[403]}</p>` : active || !managed ? action() : ""}
  <h3>${t("stagedPlans")} ${help(t("stagedPlans"), t("stagedPlansHelp"))}</h3>
  ${staged.length ? `<ul>${staged.join("")}</ul>` : `<p>${t("noOtherPlansStaged")}</p>`}`;
}

export function saasPanel(coreOrigin: string, fetcher: Fetch, session: Session) {
  const request = (path: string, change?: object, revision?: number) => fetcher(`${coreOrigin}/v1/operator/${path}`, {
    method: change ? "PUT" : "GET", redirect: "error", signal: AbortSignal.timeout(6000),
    headers: {
      authorization: `Bearer ${session.accessToken}`, accept: "application/json",
      ...(change ? { "content-type": "application/json", "if-match": `"${revision}"` } : {}),
    },
    ...(change ? { body: JSON.stringify(change) } : {}),
  });

  async function read(): Promise<Snapshot | number> {
    const response = await request("saas");
    if (!response.ok) return response.status;
    const data = await response.json() as Snapshot;
    if (!Number.isSafeInteger(data.revision) || data.revision < 0 || response.headers.get("etag") !== `"${data.revision}"`
      || typeof data.managed !== "boolean" || (data.active !== null && !pinPattern.test(data.active))
      || !Object.keys(data.plans).every(pin => pinPattern.test(pin))) return 503;
    return data;
  }

  async function render(error?: number) {
    const heading = helpHeading(t("saasPlan"), t("saasPlanHelp"));
    const alert = (status: number) => `<p role="alert">${e(messages()[status] ?? messages()[503]!)}</p>`;
    const [snapshot, offerings] = await Promise.all([
      read().catch(() => 503),
      request("offerings").then(async response => response.ok
        ? (await response.json() as { offerings: Offering[] }).offerings : undefined).catch(() => undefined),
    ]);
    let content: string;
    try {
      content = typeof snapshot === "number" ? (error ? "" : alert(snapshot)) : card(snapshot, offerings, session.csrf);
    } catch {
      content = alert(503);
    }
    return `<section id="saas">${heading}${error ? alert(error) : ""}${content}</section>`;
  }

  async function change(action: "activate" | "disable", revision: number, pin: FormDataEntryValue | null) {
    if (action === "activate" ? typeof pin !== "string" || !pinPattern.test(pin) : pin !== null) return 400;
    // The raw API also serves automation. Check the caller on every panel
    // write, even if the form was constructed outside the setup page.
    const snapshot = await read().catch(() => 503);
    if (typeof snapshot === "number") return snapshot;
    if (snapshot.namedStaff !== true) return 403;
    if (snapshot.revision !== revision) return 412;
    const body = action === "activate" ? { action, pin } : { action };
    return request("saas", body, revision).then(response => response.status).catch(() => 503);
  }

  return { render, change };
}
