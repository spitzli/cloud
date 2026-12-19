import { faviconAssets, parseBranding, type Branding } from "./console/branding.js";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { locale } from "./console/i18n.js";
import { escaping } from "./console/view.js";

const resolve = createRequire(import.meta.url).resolve;
const standalone = Bun.file(new URL("./browser/standalone.js", pathToFileURL(resolve("@scalar/api-reference"))));
const assetHeaders = { "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
const init = (basePath: string) => `Scalar.createApiReference("#reference", {
  sources: [{ url: "${basePath}/docs/openapi.json", agent: { disabled: true } }],
  layout: "modern",
  withDefaultFonts: false,
  hideClientButton: true,
  hideTestRequestButton: true,
  showDeveloperTools: "never",
  persistAuth: false,
  persistSelectedClient: false,
  telemetry: false,
});`;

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

// HTMLRewriter treats <noscript> contents as text, so mount that link explicitly.
export function referencePage(title: string, branding?: Branding, basePath = ""): Response {
  const brand = parseBranding(branding);
  const logo = brand?.docsLogo ? `<a href="/setup"><picture>
    ${brand.darkDocsLogo ? `<source media="(prefers-color-scheme: dark)" srcset="${brand.darkDocsLogo}">` : ""}
    <img height="24" src="${brand.docsLogo}" alt="${escaping(brand.productName)}">
  </picture></a>` : "";
  return new Response(`<!doctype html>
<html lang="${locale()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaping(title)}</title>${faviconAssets(brand).links}
${logo ? "<style>body{margin:0}body>a{display:block;padding:16px 24px;background:white}@media(prefers-color-scheme:dark){body>a{background:#121215}}</style>" : ""}
<script defer src="/docs/scalar.js"></script><script defer src="/docs/init.js"></script>
</head><body>${logo}<main id="reference"></main><noscript><a href="${basePath}/docs/openapi.json">OpenAPI JSON</a></noscript></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...privateReferenceHeaders, Vary: "Cookie, Accept-Language",
    },
  });
}
