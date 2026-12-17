export const UI_LIBRARY_VERSION = '0.1.0';

export const UI_STYLES = `:root {
  color-scheme: dark;
  --spitzli-bg: #101819;
  --spitzli-panel: #172223;
  --spitzli-text: #eaf3f1;
  --spitzli-muted: #a9bdba;
  --spitzli-border: #304644;
  --spitzli-accent: #65dec9;
  --spitzli-accent-text: #102321;
  --spitzli-radius: 12px;
  font: 16px/1.5 system-ui, sans-serif;
}
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; background: var(--spitzli-bg); color: var(--spitzli-text); }
.spitzli-plugin { max-width: 46rem; margin-inline: auto; padding: clamp(1rem, 3vw, 2rem); }
.spitzli-stack { display: grid; gap: .75rem; }
.spitzli-stack > * { margin-block: 0; }
.spitzli-card {
  background: var(--spitzli-panel);
  border: 1px solid var(--spitzli-border);
  border-radius: var(--spitzli-radius);
  padding: clamp(.875rem, 2vw, 1.5rem);
}
.spitzli-heading { color: var(--spitzli-text); font-weight: 680; line-height: 1.2; }
.spitzli-heading:is(h1) { font-size: clamp(1.5rem, 4vw, 2rem); }
.spitzli-heading:is(h2, h3) { font-size: 1.125rem; }
.spitzli-muted { color: var(--spitzli-muted); }
.spitzli-button {
  appearance: none;
  border: 1px solid var(--spitzli-border);
  border-radius: 6px;
  padding: .5rem .875rem;
  font: inherit;
  font-weight: 650;
  cursor: pointer;
  justify-self: start;
  background: var(--spitzli-panel);
  color: var(--spitzli-text);
}
.spitzli-button-primary {
  background: var(--spitzli-accent);
  color: var(--spitzli-accent-text);
  border-color: var(--spitzli-accent);
}
.spitzli-button:disabled { opacity: .6; cursor: default; }
.spitzli-check { display: flex; align-items: baseline; gap: .625rem; cursor: pointer; }
.spitzli-check input { flex: 0 0 auto; accent-color: var(--spitzli-accent); margin: 0; }
:focus-visible { outline: 2px solid var(--spitzli-accent); outline-offset: 3px; }
`;

export const PLUGIN_DOCUMENT_PREFIX = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="spitzli-ui" content="${UI_LIBRARY_VERSION}"><title>Spitzli UI plugin</title><style>${UI_STYLES}</style></head>
<body><main id="spitzli-plugin" class="spitzli-plugin spitzli-stack"></main><script>`;

export const PLUGIN_DOCUMENT_SUFFIX = '</script></body></html>\n';

export function hasUnsafeInlineScript(script: string): boolean {
  // HTML comments can put the parser in the script-escaped state. A subsequent
  // opening script marker can then make it consume the document's closing tag.
  return /<\/script|[\u0000\r]/i.test(script)
    || (script.includes('<!--') && /<script/i.test(script));
}
