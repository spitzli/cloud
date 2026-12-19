import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { linter } from "@codemirror/lint";
import { Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { specSyntax } from "./spec-syntax.js";

const languages = { yaml: yaml(), json: json() };
const colors = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: "var(--accent)", fontWeight: "600" },
  { tag: [tags.string, tags.content], color: "var(--sz-success)" },
  { tag: [tags.number, tags.bool, tags.null, tags.keyword], color: "var(--sz-warning)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
]));
const theme = EditorView.theme({
  "&": {
    margin: "6px 0 16px", border: "1px solid var(--border)", borderRadius: "var(--sz-radius-md)",
    backgroundColor: "var(--panel)", color: "var(--text)", overflow: "hidden",
  },
  "& + textarea[hidden]": { display: "none" },
  "&.cm-focused": { outline: "2px solid var(--accent)", outlineOffset: "3px" },
  ".cm-scroller": { font: "var(--sz-mono)", minHeight: "14rem", maxHeight: "48vh" },
  ".cm-content": { caretColor: "var(--text)" },
  ".cm-gutters": { backgroundColor: "var(--sz-surface)", color: "var(--muted)", borderColor: "var(--border)" },
  ".cm-tooltip": { backgroundColor: "var(--panel)", color: "var(--text)", borderColor: "var(--border)" },
});

function enhance(field: HTMLTextAreaElement, nonce: string) {
  const form = field.form!;
  const label = field.labels[0]!;
  const locale = document.documentElement.lang || "de";
  const upload = form.querySelector<HTMLInputElement>('input[name="file"]')!;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.id = field.id + "-status";
  status.hidden = true;
  field.after(status);
  label.id = field.id + "-label";
  const hint = document.createElement("p");
  hint.className = "notice";
  hint.id = field.id + "-hint";
  hint.textContent = locale === "en" ? "Press Tab to indent. Press Escape, then Tab to move to the next field." : "Tab zum Einrücken. Mit Escape und dann Tab zum nächsten Feld wechseln.";
  status.after(hint);
  const language = new Compartment();
  const view = new EditorView({
    doc: field.value,
    extensions: [
      EditorView.cspNonce.of(nonce), theme, colors, lineNumbers(), history(),
      EditorView.contentAttributes.of({ "aria-labelledby": label.id, "aria-describedby": hint.id + " " + status.id }),
      keymap.of([
        // Consume Escape before the surrounding native drawer closes.
        { key: "Escape", run(editor) { editor.setTabFocusMode(2000); return true; } },
        indentWithTab, ...defaultKeymap, ...historyKeymap,
      ]),
      language.of(languages[specSyntax(field.value, locale).language]),
      EditorView.updateListener.of(update => {
        if (update.docChanged) field.value = update.state.doc.toString();
      }),
      linter(editor => {
        const { language: name, error } = specSyntax(editor.state.doc.toString(), locale);
        if (language.get(editor.state) !== languages[name]) {
          editor.dispatch({ effects: language.reconfigure(languages[name]) });
        }
        status.hidden = !error;
        editor.contentDOM.setAttribute("aria-invalid", String(!!error));
        if (!error) {
          status.textContent = "";
          return [];
        }
        const to = Math.min(editor.state.doc.length, error.offset + 1);
        const from = Math.max(0, to - 1);
        const message = `${name.toUpperCase()}, ${locale === "en" ? "line" : "Zeile"} ${editor.state.doc.lineAt(from).number.toLocaleString(locale)}: ${error.message}`;
        status.textContent = message;
        return [{ from, to, severity: "error", message }];
      }, { delay: 250 }),
    ],
  });
  field.before(view.dom);
  field.hidden = true;
  label.removeAttribute("for");
  label.addEventListener("click", () => view.focus());
  form.addEventListener("submit", () => { field.value = view.state.doc.toString(); });

  const fileError = document.createElement("p");
  fileError.setAttribute("role", "alert");
  upload.after(fileError);
  upload.addEventListener("change", () => { void loadFile(); });
  async function loadFile() {
    fileError.textContent = "";
    const file = upload.files?.[0];
    if (!file) return;
    // The server prefers a posted file over pasted text. Submit only the edited copy.
    upload.value = "";
    // OS file pickers may report YAML as plain text, binary or an unknown type.
    const typeAllowed = ["", "text/plain", "application/octet-stream", "application/json",
      "application/yaml", "text/yaml", "application/x-yaml", "text/x-yaml"].includes(file.type);
    if (!/\.(ya?ml|json)$/i.test(file.name) || !typeAllowed || file.size > 256 * 1024) {
      fileError.textContent = locale === "en" ? "Choose a YAML or JSON file (.yaml, .yml, .json) up to 256 KiB." : "Bitte eine YAML- oder JSON-Datei (.yaml, .yml, .json) bis 256 KiB auswählen.";
      return;
    }
    upload.disabled = true;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submit.disabled = true;
    try {
      const text = await file.text();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    } catch {
      fileError.textContent = locale === "en" ? "Couldn’t read the file." : "Die Datei konnte nicht gelesen werden.";
    } finally {
      upload.disabled = submit.disabled = false;
    }
  }
}

const nonce = (document.currentScript as HTMLScriptElement).nonce;
for (const field of document.querySelectorAll<HTMLTextAreaElement>('textarea[name="spec"]')) {
  if (nonce) enhance(field, nonce);
}
