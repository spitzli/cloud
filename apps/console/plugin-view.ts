import { t } from "./i18n.js";
import { random } from "./auth.js";
import type { UiContribution } from "./plugin-registry.js";
import { escaping as e, id, page } from "./view.js";

const route = /^\/projects\/([1-9][0-9]{0,18})\/tools\/ui\/([a-z0-9][a-z0-9.-]{0,127})\/([a-z0-9][a-z0-9.-]{0,63})(\/context)?$/;

export function pluginTarget(path: string) {
  const match = route.exec(path);
  const [, project, plugin, contribution, context] = match ?? [];
  if (!id(project) || !plugin || !contribution) return;
  return { project, plugin, contribution, context: Boolean(context) };
}

export function contributionLinks(project: string, contributions: readonly UiContribution[]): string {
  return contributions.map(item => {
    if (item.type === "link") {
      return `<li><a href="${e(item.href)}" target="_blank" rel="noopener noreferrer">${e(item.title)}</a></li>`;
    }
    const href = `/projects/${project}/tools/ui/${item.plugin}/${item.id}`;
    return `<li><a href="${e(href)}">${e(item.title)}</a></li>`;
  }).join("");
}

export function pluginPage(
  project: string, contribution: Extract<UiContribution, { type: "page" }>,
  path: string, consoleOrigin: string, frameOrigin: string,
  panel?: { parent: { href: string; label: string }; bridge: string },
): Response {
  const src = new URL(contribution.src);
  if (src.origin !== frameOrigin) throw new Error("Unexpected UI plugin origin");
  src.searchParams.set("parent", consoleOrigin);
  src.searchParams.set("channel", random());
  return page(contribution.title,
    `<p id="plugin-status" role="status">${t("loadingPlugin")}</p>
<iframe id="plugin-frame" class="plugin-frame" title="${e(contribution.title)}" data-src="${e(src.href)}" data-context="${e(path)}/context?release=${e(contribution.releaseDigest)}" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>`,
    200, { frameOrigin, ...(panel ? { panelBridge: panel.bridge } : {}), parent: panel?.parent ?? { href: `/projects/${project}/tools`, label: t("backToProjectTools") } });
}

export const browserBridge = `
const frame = document.getElementById("plugin-frame");
const status = document.getElementById("plugin-status");
if (frame instanceof HTMLIFrameElement && status && frame.dataset.src && frame.dataset.context) {
  const channel = new URL(frame.dataset.src).searchParams.get("channel");
  let admitted = false;
  const timeout = setTimeout(() => {
    if (!admitted) {
      admitted = true;
      window.removeEventListener("message", receive);
      frame.remove();
      status.textContent = document.documentElement.lang === "en" ? "Couldn’t load the plugin." : "Plugin konnte nicht geladen werden.";
    }
  }, 10000);
  const receive = async event => {
    const message = event.data;
    const port = event.ports[0];
    if (event.origin !== "null" || event.source !== frame.contentWindow || admitted || !channel ||
        !message || typeof message !== "object" || Object.keys(message).length !== 3 ||
        message.type !== "spitzli.ui.ready" || message.version !== 1 || message.channel !== channel ||
        !port || event.ports.length !== 1) return;
    admitted = true;
    clearTimeout(timeout);
    window.removeEventListener("message", receive);
    try {
      const result = await fetch(frame.dataset.context, {
        credentials: "same-origin", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
      });
      if (!result.ok) throw new Error("Plugin access unavailable");
      port.postMessage(await result.json());
      status.hidden = true;
    } catch {
      frame.remove();
      status.textContent = document.documentElement.lang === "en" ? "Couldn’t verify plugin access." : "Plugin-Zugriff konnte nicht bestätigt werden.";
    } finally {
      port.close();
    }
  };
  window.addEventListener("message", receive);
  frame.src = frame.dataset.src;
}
`;
