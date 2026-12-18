import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

// Bun runs this macro at bundle time. The edge already serves /console.css,
// so even single-file deployments need no new asset routes or external hosts.
export function designStyles(): string {
  const file = Bun.resolveSync("@spitzli/ui/design.css", import.meta.dir);
  const css = readFileSync(file, "utf8").replace(/url\('\.\/(assets\/[^']+)'\)/g, (_, path: string) => {
    const mime = path.endsWith(".woff2") ? "font/woff2" : path.endsWith(".png") ? "image/png" : "image/svg+xml";
    return `url('data:${mime};base64,${readFileSync(join(dirname(file), path)).toString("base64")}')`;
  });
  const dark = css.match(/\[data-spitzli-theme="dark"\]\s*({[^}]+})/)?.[1];
  if (!dark) throw new Error("Missing UI dark theme");
  const hub = readFileSync(join(import.meta.dir, "../login/brand/public/spitzli/hub.svg")).toString("base64");
  const logo = readFileSync(join(import.meta.dir, "../login/brand/public/spitzli/logo.svg"), "utf8");
  const asset = (svg: string) => `url('data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}')`;
  // The compact resource glyph is muted in lists. The sidebar needs a
  // fully opaque mask for both white and active brand-colored strokes.
  const app = readFileSync(join(dirname(file), "assets/console/app.svg"), "utf8").replace('opacity="0.6"', 'opacity="1"');
  return `${css}
.rail .sz-icon[data-icon="app"] { --sz-glyph: ${asset(app)} }
:root {
  --brand-logo: ${asset(logo.replace('fill="white"', 'fill="#1a1a20"'))};
  --sidebar-logo: ${asset(logo)};
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-spitzli-theme="light"])) ${dark}
  :root:where(:not([data-spitzli-theme="light"])) { --brand-logo:var(--sidebar-logo) }
}
.hub { background: url('data:image/svg+xml;base64,${hub}') center / contain no-repeat }
${readFileSync(join(import.meta.dir, "console.css"), "utf8")}`;
}
