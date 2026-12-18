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
const messages: Record<number, string> = {
  400: "Prüfe den Plan. Er ist unbekannt oder verwendet nicht zugelassene Runner oder Plugins.",
  401: "Melde dich erneut mit deinem Staff-Konto an.",
  403: "Du brauchst ein persönliches Staff-Konto, um den SaaS-Plan zu ändern.",
  409: "Die aktive Revision des SaaS-Angebots verwendet einen anderen Plan. Prüfe die Angebotsrevisionen vor dem Wechsel.",
  412: "Der SaaS-Plan wurde inzwischen geändert. Prüfe den aktuellen Stand und bestätige die Änderung erneut.",
  503: "Der SaaS-Dienst ist gerade nicht verfügbar. Lade die Seite neu und prüfe den aktuellen Stand.",
};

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
    const label = pin ? "Plan aktivieren" : "Plan deaktivieren";
    const message = pin
      ? `Aktiviere Plan ${short(pin)}. Schalte direkt danach den SaaS-Modus beim Angebot ein, dessen aktive Revision diesen Plan verwendet. Bis dahin startet die Kundeneinrichtung ohne aktives SaaS-Angebot die bisherige Installation statt einer Angebotsinstanz.`
      : "Ohne aktiven Plan können Kunden die Einrichtung nicht starten. Wenn du den SaaS-Modus ohne Ersatz abschalten möchtest, musst du zuerst den Plan deaktivieren. Auch ein Plan aus der Konfigurationsdatei wird dann nicht mehr verwendet.";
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
      : `${matches ? "Keine aktive Angebotsrevision verwendet diesen Plan. " : ""}<a href="/offerings">Angebote prüfen</a>`;
    const list = matches?.map(item =>
      `${offeringLink(item.offering)} · Revision ${e(item.revision)}${item.active ? " (aktiv)" : ""}`).join("<br>");
    return { links, text: list || (matches ? "Keine Angebotsrevision" : "Zuordnung unbekannt") };
  };
  const staged = Object.entries(plans).filter(([pin]) => !managed || pin !== active).map(([pin, plan]) => {
    const { links, text } = references(pin);
    return `<li>${planInfo(pin, plan)}<br>${text}${action(pin, `<p>${links}</p>`)}</li>`;
  });
  return `<dl>
    <dt>Verwaltung ${help("Verwaltung", "Wenn du einen Plan aktivierst oder deaktivierst, hat deine Auswahl Vorrang vor der Konfigurationsdatei.")}</dt>
    <dd>${managed ? "Verwaltet" : "Nicht verwaltet · Konfigurationsdatei"}</dd>
    <dt>Aktiver Plan ${help("Aktiver Plan", "Der Pin kennzeichnet die genaue Planversion. Die Engine verarbeitet das Paket, der Runner führt den Auftrag aus.")}</dt>
    <dd>${active ? planInfo(active, current) : "Kein aktiver Plan"}${current ? `<br>Plugins: ${Object.keys(current.plugins).map(e).join(", ") || "Keine"}` : ""}</dd>
    <dt>SaaS-Angebot</dt><dd>${selected ? offeringLink(selected) : offerings ? "Keines" : "Angebote nicht verfügbar"}</dd>
  </dl>
  ${active && offerings && !selected?.activeRevision ? `<p class="warning">Die Kundeneinrichtung nutzt die bisherige Installation. Aktiviere den SaaS-Modus beim Angebot mit der passenden aktiven Revision. ${references(active).links}</p>` : ""}
  ${!snapshot.namedStaff ? `<p class="notice">${messages[403]}</p>` : active || !managed ? action() : ""}
  <h3>Bereitgestellte Pläne ${help("Bereitgestellte Pläne", "Hier siehst du, welche Angebotsrevisionen den jeweiligen Plan fest vorgeben. Neue Pläne lädst du über die Operator-API hoch.")}</h3>
  ${staged.length ? `<ul>${staged.join("")}</ul>` : "<p>Keine weiteren Pläne bereitgestellt.</p>"}`;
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
    const heading = helpHeading("SaaS-Plan", "Der Plan bestimmt, wie die Installation für neue Kunden eingerichtet wird. Bestehende Instanzen behalten ihre Version.");
    const alert = (status: number) => `<p role="alert">${e(messages[status] ?? messages[503]!)}</p>`;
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
