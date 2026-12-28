// The issuer only serves the original three paths. Never expose the Kit
// output directory or serve the application shell for unknown auth routes.
const pages = new Map([
  ["/login", "login.html"],
  ["/consent", "consent.html"],
  ["/login.js", "login.js"],
]);

const asset = (file: string) => Bun.file(new URL("./dist/" + file, import.meta.url));

export async function assertBuiltPages() {
  for (const file of pages.values()) {
    if (!await asset(file).exists()) throw new Error("Missing Auth pages. Run bun run build before starting Spitzli Auth.");
  }
}

export function formPage(path: string) {
  const file = pages.get(path);
  if (!file) return;
  return new Response(asset(file), { headers: {
    "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8",
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  } });
}
