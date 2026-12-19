import { parseDocument } from "yaml";

type Syntax = { language: "json" | "yaml"; error?: { offset: number; message: string } };

export function specSyntax(text: string, locale = "de"): Syntax {
  try {
    JSON.parse(text);
    return { language: "json" };
  } catch (error) {
    if (/^\s*(?:\{|\[)/.test(text)) {
      const message = error instanceof Error ? error.message : locale === "en" ? "Invalid JSON" : "Ungültiges JSON";
      const position = /position (\d+)/.exec(message);
      return { language: "json", error: { offset: Number(position?.[1] ?? text.length), message } };
    }
  }

  // Inspect syntax without resolving aliases or constructing a JS object.
  const doc = parseDocument(text, { prettyErrors: false });
  const problem = doc.errors[0];
  if (problem) return { language: "yaml", error: { offset: problem.pos[0], message: problem.message } };
  return { language: "yaml" };
}
