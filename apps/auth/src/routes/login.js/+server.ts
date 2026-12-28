import source from "../../lib/login.ts?raw";

export const prerender = true;

export async function GET() {
  const built = await Bun.build({
    files: { "login.ts": source },
    entrypoints: ["login.ts"],
    target: "browser",
    format: "iife",
    minify: true,
  });
  const [script] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || script?.kind !== "entry-point") {
    throw new Error("Expected one browser script for Spitzli Auth");
  }
  return new Response(script, { headers: { "content-type": "text/javascript" } });
}
