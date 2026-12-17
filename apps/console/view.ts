import { UI_STYLES } from "@spitzli/ui/styles";

export function escaping(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);
}

export function id(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export function go(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export function fail(status: number, account = false): Response {
  const copy: Record<number, [string, string]> = {
    400: ["Anfrage ungültig", account ? "Prüfe die Eingaben und versuche es erneut." : "Öffne die App und starte den Vorgang erneut."],
    401: ["Anmeldung erforderlich", account ? "Melde dich erneut an." : "Öffne die App und melde dich erneut an."],
    403: ["Zugriff verweigert", "Dein Konto hat für diesen Vorgang keine Berechtigung."],
    404: ["Seite nicht gefunden", account ? "Prüfe den Link oder den Einladungsnachweis." : "Prüfe den Link zur App."],
    405: ["Aktion nicht unterstützt", "Öffne die Seite und verwende die Aktionen dort."],
    409: ["Änderung nicht möglich", "Lade die Seite erneut und prüfe die aktuellen Rollen und Ressourcen."],
    503: ["Dienst nicht verfügbar", "Der Vorgang kann gerade nicht abgeschlossen werden."],
  };
  const [title, body] = copy[status] ?? copy[503]!;
  const back = account ? '<a href="/account">Zum Konto</a>' : '<a href="/">Eine App öffnen</a>';
  return page(title, `<section><p>${body}</p>${back}</section>`, status in copy ? status : 503);
}

export const stylesheet = `
${UI_STYLES}
:root{--bg:var(--spitzli-bg);--panel:var(--spitzli-panel);--text:var(--spitzli-text);--muted:var(--spitzli-muted);--border:var(--spitzli-border);--accent:var(--spitzli-accent)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text)}
header{border-bottom:1px solid var(--border);padding:16px 24px}header a{color:var(--text);font-weight:700}
main{width:min(650px,calc(100% - 32px));margin:56px auto}h1{font-size:clamp(1.75rem,4vw,2.4rem);line-height:1.15;margin:0 0 16px}
section{margin:24px 0;padding:24px;border:1px solid var(--border);background:var(--panel);border-radius:12px}
a{color:var(--accent);text-underline-offset:.2em}p{margin:0 0 16px}label,dt{display:block;color:var(--muted)}
dd{margin:0 0 16px;overflow-wrap:anywhere}code{font:0.9em ui-monospace,monospace}
input{display:block;width:100%;margin:6px 0 16px;padding:10px;background:var(--bg);border:1px solid var(--border);color:var(--text);border-radius:6px}
button{color:#102321;background:var(--accent);border:0;border-radius:6px;padding:10px 15px;font:inherit;font-weight:650;cursor:pointer}
button:focus-visible,input:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.notice{color:var(--muted)}nav{display:flex;gap:16px;flex-wrap:wrap}
main:has(.plugin-frame){width:min(980px,calc(100% - 32px))}
.plugin-frame{display:block;width:100%;height:min(75vh,720px);min-height:320px;border:1px solid var(--border);border-radius:12px;background:var(--panel)}
#plugin-status{margin:12px 0;color:var(--muted)}
main:has(.account-page){width:min(900px,calc(100% - 32px))}
.account-page nav{align-items:center}.account-page h2{margin:0 0 16px}.account-page h3{margin:20px 0 12px}
.account-page ul{padding-inline-start:20px}.account-page li{margin-block:8px;overflow-wrap:anywhere}
.actions{display:flex;align-items:end;gap:10px;flex-wrap:wrap}.actions>label{flex:1 1 11rem;min-width:0}
.actions select,.actions input{margin-bottom:0}.actions button{min-height:44px}
select{display:block;width:100%;margin:6px 0 16px;padding:10px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;font:inherit}
select:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.account-page fieldset{margin:12px 0 16px;border:1px solid var(--border);border-radius:6px;padding:8px 12px}
.account-page fieldset input{display:inline;width:auto;margin:0 6px 0 0}
.account-page details+details{margin-top:12px}.account-page summary{cursor:pointer}.account-page details>form{margin-top:12px}
.account-page .iam-row{padding:10px 0;border-bottom:1px solid var(--border)}
.account-page .iam-row:last-child{border-bottom:0}
.account-page .secondary{color:var(--text);background:var(--panel);border:1px solid var(--border)}
main:has(.wide-page){width:min(1100px,calc(100% - 32px))}
.table-scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--border);overflow-wrap:anywhere}th{color:var(--muted);font-weight:600}
.badge{display:inline-block;border-radius:999px;padding:1px 10px;font-size:.85em;border:1px solid var(--border);white-space:nowrap}
.badge[data-state=ready]{color:#102321;background:var(--accent);border-color:var(--accent)}
.badge[data-state=provisioning],.badge[data-state=reconciling],.badge[data-state=pending]{color:#f5d68a;border-color:#8a6d2a}
.badge[data-state=deleting],.badge[data-state=paused]{color:#f2a7a0;border-color:#8a3d36}
textarea{display:block;width:100%;margin:6px 0 16px;padding:10px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:6px;font:0.9em ui-monospace,monospace;resize:vertical}
textarea:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.warning{border-color:#8a6d2a}.check{display:flex;align-items:center;gap:9px;margin:10px 0 16px}.check input{width:auto;margin:0}
`;

/** Lifecycle badge shared by the Console and the operator panel. */
export const instanceStates: Record<string, string> = {
  pending: "Ausstehend", provisioning: "Wird bereitgestellt", ready: "Bereit", reconciling: "Wird aktualisiert",
  deleting: "Wird gelöscht", deleted: "Gelöscht", paused: "Pausiert",
};

export function stateBadge(state: string): string {
  return `<span class="badge" data-state="${escaping(state)}">${escaping(instanceStates[state] ?? state)}</span>`;
}

/** States the runner is still working on; their pages reload themselves. */
export function transitional(state: string): boolean {
  return state === "pending" || state === "provisioning" || state === "reconciling" || state === "deleting";
}

// The single copy button script; the value is rendered server-side in a readonly input.
export const copyScript = `for(const b of document.querySelectorAll("[data-copy]"))b.addEventListener("click",async()=>{const i=document.getElementById(b.dataset.copy);try{await navigator.clipboard.writeText(i.value);b.textContent="Kopiert"}catch{i.select()}});`;

export function page(title: string, html: string, status = 200,
  options: { frameOrigin?: string; projectTool?: true; copy?: true; refresh?: number } = {}): Response {
  const script = options.frameOrigin ? '<script src="/plugin-bridge.js" defer></script>'
    : options.projectTool ? '<script src="/project-tool.js" defer></script>'
    : options.copy ? '<script src="/copy.js" defer></script>' : "";
  const refresh = options.refresh ? `<meta http-equiv="refresh" content="${options.refresh}">` : "";
  const policy = (script ? "; script-src 'self'; connect-src 'self'" : "")
    + (options.frameOrigin ? `; frame-src ${options.frameOrigin}` : "");
  return new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}<title>${escaping(title)} · Spitzli Cloud</title><link rel="stylesheet" href="/console.css">${script}</head><body><header><a href="/">Spitzli Cloud</a></header><main><h1>${escaping(title)}</h1>${html}</main></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'${policy}`,
      "Referrer-Policy": status < 400 ? "same-origin" : "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
