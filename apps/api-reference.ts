import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { escaping } from "./console/view.js";

const resolve = createRequire(import.meta.url).resolve;
const standalone = Bun.file(new URL("./browser/standalone.js", pathToFileURL(resolve("@scalar/api-reference"))));
const assetHeaders = { "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
const init = `Scalar.createApiReference("#reference", {
  sources: [{ url: "/docs/openapi.json", agent: { disabled: true } }],
  layout: "modern",
  withDefaultFonts: false,
  hideClientButton: true,
  hideTestRequestButton: true,
  showDeveloperTools: "never",
  persistAuth: false,
  persistSelectedClient: false,
  telemetry: false,
});`;

export function referenceAsset(path: string): Response | undefined {
  if (path === "/docs/scalar.js") {
    return new Response(standalone, { headers: { ...assetHeaders, "Content-Type": "text/javascript; charset=utf-8" } });
  }
  if (path === "/docs/init.js") {
    return new Response(init, { headers: { ...assetHeaders, "Content-Type": "text/javascript; charset=utf-8" } });
  }
}

export const privateReferenceHeaders = {
  "Cache-Control": "private, no-store", Vary: "Cookie", "X-Robots-Tag": "noindex, nofollow",
};

export function referencePage(title: string, privatePage = false): Response {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escaping(title)}</title>
<script defer src="/docs/scalar.js"></script><script defer src="/docs/init.js"></script>
</head><body><main id="reference"></main><noscript><a href="/docs/openapi.json">OpenAPI JSON</a></noscript></body></html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...(privatePage ? privateReferenceHeaders : {}),
    },
  });
}
