import { authorizationCode, clearCookie, loadConfig, now, openCookie, random, sameSecret, sealCookie, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { escaping as e, page, stylesheet } from "../console/view.js";
import { privateReferenceHeaders, referenceAsset, referencePage } from "../api-reference.js";
import operatorReference from "./openapi.json";

const LOGIN = "__Host-spitzli-operator-login";
const SESSION = "__Host-spitzli-operator-session";

type Login = { state: string; verifier: string; docs?: boolean; expires: number };
type Session = { accessToken: string; csrf: string; expires: number };
type Configuration = { revision: number; settings: Record<string, unknown> };

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function redirect(location: string, ...cookies: string[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function statusPage(status: number): Response {
  const text = status === 401 || status === 403 ? "Dieses Konto hat keinen Zugriff auf die Installation."
    : status === 412 ? "Die Konfiguration wurde bereits geändert. Öffne den Wizard erneut und prüfe die aktuelle Revision."
    : status === 409 ? "Die Änderung betrifft einen bestehenden Dateibereich."
    : status === 400 ? "Prüfe die Eingaben und öffne den Wizard erneut."
    : "Die Konfigurations-API ist gerade nicht verfügbar.";
  return page("Installation konfigurieren", `<section><p>${text}</p><a href="/setup">Zum Wizard</a></section>`, status);
}

function wizard(current: Configuration, session: Session): Response {
  const storage = record(current.settings.file_storage);
  const instances = Object.keys(record(storage.backends));
  const policies = Object.entries(record(storage.placement));
  const fields = `<input type="hidden" name="csrf" value="${e(session.csrf)}"><input type="hidden" name="revision" value="${current.revision}">`;
  const lanes = current.settings.worker_concurrency;
  const saved = typeof lanes === "number" && Number.isInteger(lanes) && lanes >= 1 && lanes <= 8 ? lanes : 1;
  const purposes = policies.length === 0
    ? '<p>Es sind noch keine Speicherzwecke eingerichtet.</p>'
    : `<ul>${policies.map(([purpose, data]) => {
      const rule = record(data);
      return `<li>${e(purpose)} – ${e(typeof rule.default === "string" ? rule.default : "Nur Workspace-Regeln")}</li>`;
    }).join("")}</ul>
    <form method="post" action="/setup">${fields}
      <label for="purpose">Speicherzweck</label><select required name="purpose" id="purpose">${policies.map(([name]) => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      <label for="backend">Neues Standard-Backend</label><select required name="backend" id="backend"><option value="">Bitte auswählen</option>${instances.map(name => `<option value="${e(name)}">${e(name)}</option>`).join("")}</select>
      <button name="action" value="placement">Speicherregel speichern</button>
    </form>`;
  return page("Installation einrichten", `
    <nav><a href="/docs">Operator-API</a></nav>
    <section><h2>Installation</h2><dl><dt>Datenbank</dt><dd>Verbunden</dd><dt>Konfigurationsrevision</dt><dd>${current.revision}</dd></dl></section>
    <section><h2>Provisionierungs-Worker</h2><form method="post" action="/setup">${fields}
      <label for="worker-concurrency">Gleichzeitige Aufträge</label><input id="worker-concurrency" name="lanes" type="number" min="1" max="8" value="${saved}" required>
      <p class="notice">Der Worker übernimmt die Einstellung beim Neustart.</p>
      <button name="action" value="workers">Worker-Einstellung speichern</button>
    </form></section>
    <section><h2>Speicherzuordnung</h2>${purposes}</section>
    <form method="post" action="/logout"><input type="hidden" name="csrf" value="${e(session.csrf)}"><button type="submit">Abmelden</button></form>
  `);
}

export function createOperator(config: ConsoleConfig, fetcher: Fetch = fetch) {
  const flow = authorizationCode(config, fetcher, `${config.origin}/api/auth/callback`);
  const configurationUrl = `${config.coreOrigin}/v1/operator/config`;

  function configuration(session: Pick<Session, "accessToken">, settings?: object, revision?: number) {
    return fetcher(configurationUrl, {
      method: settings ? "PUT" : "GET",
      redirect: "error", signal: AbortSignal.timeout(6000),
      headers: {
        authorization: `Bearer ${session.accessToken}`, accept: "application/json",
        ...(settings ? { "content-type": "application/json", "if-match": `"${revision}"` } : {}),
      },
      ...(settings ? { body: JSON.stringify(settings) } : {}),
    });
  }

  async function snapshot(response: Response): Promise<Configuration> {
    const data = record(await response.json());
    const revision = data.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
      response.headers.get("etag") !== `"${revision}"`) {
      throw new Error("invalid operator configuration revision");
    }
    return { revision, settings: record(data.settings) };
  }

  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const session = openCookie<Session>(config, request, SESSION);
      if (request.method === "GET") {
        const asset = referenceAsset(path);
        if (asset) return asset;
        if (path === "/docs" || path === "/docs/openapi.json") {
          const spec = path === "/docs/openapi.json";
          const verified = session ? await fetcher(configurationUrl, {
            method: "HEAD", redirect: "error", signal: AbortSignal.timeout(6000),
            headers: { authorization: `Bearer ${session.accessToken}` },
          }) : undefined;
          if (!verified?.ok) {
            const status = verified?.status ?? 401;
            if (spec) return new Response(null, { status, headers: privateReferenceHeaders });
            if (status === 401) return redirect("/login?next=docs", clearCookie(SESSION));
            const response = statusPage(status);
            for (const [key, value] of Object.entries(privateReferenceHeaders)) response.headers.set(key, value);
            return response;
          }
          return spec
            ? Response.json(operatorReference, { headers: { ...privateReferenceHeaders, "X-Content-Type-Options": "nosniff" } })
            : referencePage("Spitzli Cloud Operator API", true);
        }
        if (path === "/console.css") return new Response(stylesheet, { headers: { "content-type": "text/css; charset=utf-8" } });
        if (path === "/") {
          return session ? redirect("/setup") : page("Spitzli Cloud Betrieb",
            '<section><p>Melde dich mit deinem Staff-Konto an, um die Installation einzurichten.</p><a href="/login">Anmelden</a></section>');
        }
        if (path === "/login") {
          const login = await flow.begin(config.scopes, "login");
          const docs = url.searchParams.get("next") === "docs";
          return redirect(login.destination, sealCookie(config, LOGIN, { state: login.state, verifier: login.verifier, docs }, now() + 600));
        }
        if (path === "/api/auth/callback") {
          const login = openCookie<Login>(config, request, LOGIN);
          const state = url.searchParams.get("state") ?? "";
          const code = url.searchParams.get("code") ?? "";
          if (!login || !code || code.length > 1024 || !sameSecret(login.state, state)) return statusPage(400);
          const token = await flow.exchange(code, login.verifier);
          if (!token) return statusPage(401);
          const verified = await configuration(token);
          if (!verified.ok) {
            const response = statusPage(verified.status);
            response.headers.append("Set-Cookie", clearCookie(LOGIN));
            return response;
          }
          return redirect(login.docs ? "/docs" : "/setup", clearCookie(LOGIN), sealCookie(config, SESSION, { ...token, csrf: random() }, token.expires));
        }
        if (path === "/setup") {
          if (!session) return redirect("/");
          const response = await configuration(session);
          return response.ok ? wizard(await snapshot(response), session) : statusPage(response.status);
        }
      }
      if (request.method === "POST" && (path === "/setup" || path === "/logout")) {
        if (!session || request.headers.get("origin") !== config.origin) return statusPage(403);
        const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/x-www-form-urlencoded") return statusPage(400);
        const form = await request.formData();
        const csrf = form.get("csrf");
        if (typeof csrf !== "string" || !sameSecret(session.csrf, csrf)) return statusPage(403);
        if (path === "/logout") return redirect("/", clearCookie(SESSION), clearCookie(LOGIN));
        const displayedRevision = form.get("revision");
        if (typeof displayedRevision !== "string" || !/^[0-9]{1,16}$/.test(displayedRevision)
          || !Number.isSafeInteger(Number(displayedRevision))) return statusPage(400);
        const existing = await configuration(session);
        if (!existing.ok) return statusPage(existing.status);
        const current = await snapshot(existing);
        if (Number(displayedRevision) !== current.revision) return statusPage(412);
        const action = form.get("action");
        let settings: Record<string, unknown>;
        if (action === "workers") {
          const lanes = form.get("lanes");
          if (typeof lanes !== "string" || !/^[1-8]$/.test(lanes)) return statusPage(400);
          settings = { ...current.settings, worker_concurrency: Number(lanes) };
        } else if (action === "placement") {
          const purpose = form.get("purpose");
          const backend = form.get("backend");
          const storage = record(current.settings.file_storage);
          const placement = record(storage.placement);
          if (typeof purpose !== "string" || typeof backend !== "string" ||
            !Object.hasOwn(placement, purpose) || !Object.hasOwn(record(storage.backends), backend)) return statusPage(400);
          settings = { ...current.settings, file_storage: {
            ...storage, placement: { ...placement, [purpose]: { ...record(placement[purpose]), default: backend } },
          } };
        } else return statusPage(400);
        const saved = await configuration(session, settings, current.revision);
        return saved.ok ? redirect("/setup") : statusPage(saved.status);
      }
      return page("Seite nicht gefunden", '<a href="/">Zum Betriebspanel</a>', 404);
    } catch {
      return statusPage(503);
    }
  };
}

if (import.meta.main) {
  const path = Bun.argv[2];
  if (!path) throw new Error("Usage: bun apps/operator/server.ts PATH_TO_CONFIG_JSON");
  const config = loadConfig(path);
  if (config.bind !== "127.0.0.1" && config.bind !== "::1") throw new Error("Bind the operator panel to loopback");
  Bun.serve({ hostname: config.bind, port: config.port, maxRequestBodySize: 4096, fetch: createOperator(config) });
}
