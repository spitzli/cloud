import { faviconAssets, parseBranding, type Branding } from "./console/branding.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { gettext } from "./operator/stripe-gettext.js";
import { locale } from "./console/i18n.js";
import { escaping } from "./console/view.js";

const resolve = createRequire(import.meta.url).resolve;
const standalone = Bun.file(new URL("./browser/standalone.js", pathToFileURL(resolve("@scalar/api-reference"))));
const assetHeaders = { "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
const init = (basePath: string) => `(async () => {
  const panel = document.getElementById("reference");
  const catalog = document.getElementById("catalog");
  if (!window.Scalar?.createApiReference) return;
  const source = { url: "${basePath}/docs/openapi.json" };
  try {
    const response = await fetch(source.url, {
      credentials: "same-origin", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error();
    const content = await response.json();
    if (!content.openapi || !content.paths) throw new Error();
    const viewer = Scalar.createApiReference(panel, {
      content,
      layout: "modern",
      agent: { disabled: true },
      withDefaultFonts: false,
      hideClientButton: true,
      hideTestRequestButton: true,
      showDeveloperTools: "never",
      persistAuth: false,
      persistSelectedClient: false,
      telemetry: false,
    });
    const check = () => {
      if (!panel.querySelector("h1, h2, [data-testid='sidebar']")) return false;
      catalog.hidden = true;
      return true;
    };
    if (!check()) {
      const observer = new MutationObserver(() => {
        if (check()) observer.disconnect();
      });
      observer.observe(panel, { childList: true, subtree: true });
      setTimeout(() => {
        observer.disconnect();
        if (!catalog.hidden) { viewer?.destroy?.(); panel.hidden = true; }
      }, 12000);
    }
  } catch { panel.hidden = true; }
})();`;

export function referenceAsset(path: string, basePath = ""): Response | undefined {
  if (path === "/docs/scalar.js") {
    return new Response(standalone, { headers: { ...assetHeaders, "Content-Type": "text/javascript; charset=utf-8" } });
  }
  if (path === "/docs/init.js") {
    return new Response(init(basePath), { headers: { ...assetHeaders, "Content-Type": "text/javascript; charset=utf-8" } });
  }
}

export const privateReferenceHeaders = {
  "Cache-Control": "private, no-store", Vary: "Cookie", "X-Robots-Tag": "noindex, nofollow",
};

export function referencePage(title: string, branding?: Branding, paths: Record<string, unknown> = {}): Response {
  const entries = Object.entries(paths).flatMap(([path, actions]) =>
    Object.entries(actions as Record<string, {summary?: string; operationId?: string}>)
      .filter(([method]) => /^(get|post|put|delete|patch|head|options)$/.test(method))
      .map(([method, op]) => `<details><summary><b>${method.toUpperCase()}</b> <code>${escaping(path)}</code>
        <span>${escaping(op.summary ?? op.operationId ?? "")}</span></summary>
        <pre>${escaping(JSON.stringify(op, null, 2))}</pre></details>`)).join("");
  const brand = parseBranding(branding);
  const logo = brand?.docsLogo ? `<a href="/setup"><picture>
    ${brand.darkDocsLogo ? `<source media="(prefers-color-scheme: dark)" srcset="${brand.darkDocsLogo}">` : ""}
    <img height="24" src="${brand.docsLogo}" alt="${escaping(brand.productName)}">
  </picture></a>` : "";
  return new Response(`<!doctype html>
<html lang="${locale()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaping(title)}</title>${faviconAssets(brand).links}
<style>
body{margin:0;color-scheme:light dark;background:Canvas;color:CanvasText;font:16px/1.5 system-ui}
#catalog{max-width:70rem;margin:auto;padding:1.5rem}
#catalog[hidden],#reference[hidden]{display:none}
#reference:not(:empty){min-height:calc(100dvh - 57px)}
#reference:not([hidden]):not(:empty) + #catalog{display:none}
#docs-nav{display:flex;align-items:center;gap:1.25rem;flex-wrap:wrap;padding:12px 20px;min-height:32px;font-size:14px;border-bottom:1px solid color-mix(in srgb,CanvasText 15%,transparent)}
#docs-nav a{color:inherit;text-decoration:none}
#docs-nav a:hover{text-decoration:underline}
#docs-nav a:last-child{margin-left:auto}
#docs-nav img{display:block;max-width:144px;object-fit:contain}
@media(max-width:520px){#docs-nav{gap:.65rem;padding:10px 12px;font-size:13px}#docs-nav picture{display:none}}
#catalog h1{font-size:clamp(1.35rem,4vw,2rem)}
#catalog details{border-top:1px solid color-mix(in srgb,CanvasText 22%,transparent);padding:.9rem 0}
#catalog summary{cursor:pointer;overflow-wrap:anywhere}#catalog b{display:inline-block;min-width:5rem}
#catalog span{display:block;opacity:.8;margin:.35rem 0 0 1.1rem}
#catalog pre{overflow:auto;max-height:60vh;padding:1rem;background:color-mix(in srgb,CanvasText 6%,Canvas)}
</style>
<script defer src="/docs/scalar.js"></script><script defer src="/docs/init.js?v=3"></script>
</head><body><nav id="docs-nav">${logo}<a href="/setup">← ${gettext("Back to installation")}</a>
<a href="/docs/openapi.json">OpenAPI JSON</a></nav>
<main id="reference"></main><section id="catalog"><h1>${escaping(title)}</h1>${entries}</section></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...privateReferenceHeaders, Vary: "Cookie, Accept-Language",
    },
  });
}
