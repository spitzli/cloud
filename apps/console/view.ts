export function escaping(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char);
}

export const stylesheet = `
:root{color-scheme:dark;--bg:#101819;--panel:#172223;--text:#eaf3f1;--muted:#a9bdba;--border:#304644;--accent:#65dec9;font:16px/1.5 system-ui,sans-serif}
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
`;

export function page(title: string, html: string, status = 200): Response {
  return new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escaping(title)} · Spitzli Cloud</title><link rel="stylesheet" href="/console.css"></head><body><header><a href="/">Spitzli Cloud</a></header><main><h1>${escaping(title)}</h1>${html}</main></body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": status < 400 ? "same-origin" : "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
