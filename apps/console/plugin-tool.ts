import { formatNumber, t } from "./i18n.js";
import { escaping as e, page } from "./view.js";

type Field = { field: string; label: string };
type ProjectView = { version: 1; actionLabel: string; fields: Field[] };
type Release = { manifestSha256: string; version: string };

type ToolLink = { namespace: string; title: string; path: string };
export type Tool = ToolLink & ({ view?: undefined; release?: undefined } | { view: ProjectView; release: Release });

export function releaseDigest(value: string) {
  return /^[a-f0-9]{64}$/.test(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 160;
}

function viewField(value: unknown): value is Field {
  if (!value || typeof value !== "object") return false;
  const { field, label } = value as Partial<Field>;
  return typeof field === "string" && /^[A-Za-z_][A-Za-z_0-9]{0,255}$/.test(field) && text(label);
}

export function declaredTool(value: unknown, project: string): Tool | undefined {
  if (!value || typeof value !== "object") return;
  const { namespace, title, path, view, release } = value as Partial<ToolLink> & {
    view?: Partial<ProjectView>; release?: Partial<Release>;
  };
  if (typeof namespace !== "string" || namespace.length > 100 ||
      !/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*$/.test(namespace) ||
      !text(title) || typeof path !== "string") return;
  const prefix = `/v1/projects/${project}/extensions/${namespace}/`;
  if (!path.startsWith(prefix) || !/^[a-z][a-z0-9_]{0,63}$/.test(path.slice(prefix.length))) return;
  const tool = { namespace, title, path };
  if (view === undefined && release === undefined) return tool;
  if (view?.version !== 1 || !text(view.actionLabel) || !Array.isArray(view.fields) ||
      view.fields.length < 1 || view.fields.length > 16 || !view.fields.every(viewField) ||
      new Set(view.fields.map(field => field.field)).size !== view.fields.length ||
      typeof release?.manifestSha256 !== "string" || !releaseDigest(release.manifestSha256) ||
      !text(release.version)) return;
  return { ...tool, view: { version: 1, actionLabel: view.actionLabel, fields: view.fields },
    release: { manifestSha256: release.manifestSha256, version: release.version } };
}

export function declaredValues(view: ProjectView, result: Record<string, unknown>): string[] {
  return view.fields.map(({ field }) => {
    const value = Object.hasOwn(result, field) ? result[field] : undefined;
    switch (typeof value) {
      case "string": return Array.from(value).slice(0, 4096).join("") || "—";
      case "boolean": return value ? t("yes") : t("no");
      case "number": return formatNumber(value);
      default: return "—";
    }
  });
}

export function toolView(project: string, tool: Tool, result?: Record<string, unknown>): Response {
  const parent = { href: `/projects/${project}/tools`, label: t("backToProjectTools") };
  const path = `/projects/${project}/tools/${e(tool.namespace)}`;
  if (tool.view) {
    const values = result ? declaredValues(tool.view, result) : [];
    const rows = tool.view.fields.map(({ label }, index) =>
      `<dt>${e(label)}</dt><dd data-tool-value>${e(values[index] ?? "")}</dd>`).join("");
    return page(tool.title, `
      <section>
        <dl><dt>${t("project")}</dt><dd><code>${project}</code></dd><dt>Release</dt><dd>${e(tool.release.version)}</dd></dl>
        <dl data-tool-result${result ? "" : " hidden"}>${rows}</dl>
        <form data-project-tool method="post" action="${path}?release=${tool.release.manifestSha256}">
          <button type="submit">${e(tool.view.actionLabel)}</button>
        </form>
        <p data-tool-status role="status"></p>
      </section>`, 200, { projectTool: true, parent });
  }
  const rows = result ? `<dl>${Object.entries(result).map(([key, value]) =>
    `<dt>${e(key)}</dt><dd><code>${e(typeof value === "string" ? value : JSON.stringify(value))}</code></dd>`).join("")}</dl>` : "";
  return page(tool.title, `<section><dl><dt>${t("project")}</dt><dd><code>${project}</code></dd><dt>${t("extension")}</dt><dd><code>${e(tool.namespace)}</code></dd></dl>${rows}<form method="post" action="${path}"><button type="submit">${result ? t("runAgain") : t("run")}</button></form></section>`, 200, { parent });
}

export const projectToolScript = `
const form = document.querySelector("form[data-project-tool]");
const button = form?.querySelector("button");
const result = document.querySelector("[data-tool-result]");
const status = document.querySelector("[data-tool-status]");
const cells = Array.from(document.querySelectorAll("[data-tool-value]"));
if (form && button && result && status) {
  let request;
  function clearResult() {
    result.hidden = true;
    for (const cell of cells) cell.textContent = "";
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (button.disabled) return;
    const pending = new AbortController();
    request = pending;
    button.disabled = true;
    clearResult();
    status.textContent = document.documentElement.lang === "en" ? "Checking status…" : "Status wird abgefragt.";
    let refresh = false;
    try {
      const response = await fetch(form.action, {
        method: "POST", headers: { Accept: "application/json" }, signal: pending.signal,
        cache: "no-store", credentials: "same-origin", redirect: "error",
      });
      if (pending.signal.aborted) return;
      if ([401, 403, 404, 409].includes(response.status)) {
        refresh = true;
        status.textContent = document.documentElement.lang === "en" ? "Access or release changed. Reload the page." : "Zugriff oder Release hat sich geändert. Lade die Seite neu.";
        return;
      }
      if (!response.ok) throw new Error("Status read failed");
      const data = await response.json();
      if (pending.signal.aborted) return;
      if (!Array.isArray(data.values) || data.values.length !== cells.length ||
          !data.values.every(value => typeof value === "string")) throw new Error("Invalid status");
      cells.forEach((cell, index) => { cell.textContent = data.values[index]; });
      result.hidden = false;
      status.textContent = "";
    } catch {
      if (!pending.signal.aborted) status.textContent = document.documentElement.lang === "en" ? "Couldn’t retrieve the status." : "Status konnte nicht abgefragt werden.";
    } finally {
      if (!pending.signal.aborted && !refresh) button.disabled = false;
      if (request === pending) request = undefined;
    }
  });
  window.addEventListener("pagehide", () => { request?.abort(); clearResult(); });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
}
`;
