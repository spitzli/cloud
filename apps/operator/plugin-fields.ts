// The server renders approved metadata as text. JSON Schema validation remains
// authoritative in Core. A schema never defines a URL, script, or HTML fragment.
import { Ajv2020 } from "ajv/dist/2020.js";
import { locale } from "../console/i18n.js";
import { escaping as e } from "../console/view.js";
import { isObject, PluginError, type Installation } from "./plugin-client.js";
import { gettext } from "./plugin-gettext.js";

type ObjectMap = Record<string, unknown>;
type Field = { key: string; schema: ObjectMap; required: boolean; name: string };
export function copy(plugin: Installation, msgid: string): string {
  const de = plugin.ui.translations.de;
  return locale() === "de" && plugin.ui.domain === plugin.plugin && de && Object.hasOwn(de, msgid) && de[msgid]
    ? de[msgid]
    : msgid;
}
function caption(plugin: Installation, schema: ObjectMap, key: string) {
  return typeof schema.title === "string" ? copy(plugin, schema.title) : key;
}
const sensitiveKey = (name: string) =>
  /secret|password|credential|authorization|access.?key|private.?key|api.?key|token|dsn|cookie|signature|session.?url|^__proto__$|^constructor$|^prototype$/i.test(
    name,
  );
const sensitiveText = (text: string) =>
  /(?:sk|rk)_(?:test|live)_|whsec_|_secret_|bearer\s+|-----BEGIN [^\n]*PRIVATE KEY|\w+:\/\/[^/\s]+@|https?:\/\/[^\s]+[?&#](?:key|token|code|secret)=/i.test(
    text,
  );
function allowed(schema: ObjectMap) {
  return schema.writeOnly !== true && schema.format !== "password" && schema["x-secret"] !== true;
}
function safeData(v: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (typeof v === "string") return !sensitiveText(v);
  if (typeof v === "number") return Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v));
  if (Array.isArray(v)) return v.every((child) => safeData(child, depth + 1));
  if (isObject(v))
    return Object.entries(v).every(([name, child]) => !sensitiveKey(name) && safeData(child, depth + 1));
  return v === null || typeof v === "boolean";
}

function fields(schema: ObjectMap): Field[] {
  const properties = schema.properties;
  if (!properties && schema.type === "object") return [];
  if (!isObject(properties) || Object.keys(properties).length > 128) throw new PluginError(422);
  return Object.entries(properties).map(([key, raw], i) => {
    if (!isObject(raw) || sensitiveKey(key) || !allowed(raw)) throw new PluginError(422);
    return {
      key,
      schema: raw,
      required: Array.isArray(schema.required) && schema.required.includes(key),
      name: "field_" + i,
    };
  });
}
function choices(s: ObjectMap): unknown[] | undefined {
  if (Array.isArray(s.enum)) return s.enum as unknown[];
  // Protobuf enum schemas accept the symbolic name or its numeric value.
  const variants = Array.isArray(s.anyOf) ? s.anyOf.filter(isObject) : [];
  if (variants.some((v) => v.type === "integer")) {
    const names = variants.find((v) => Array.isArray(v.enum))?.enum;
    if (Array.isArray(names)) return names as unknown[];
  }
  return s.type === "boolean" ? [true, false] : undefined;
}
function input(plugin: Installation, f: Field, current: unknown) {
  const { name, schema: s, key, required } = f;
  const title = e(caption(plugin, s, key));
  const help = typeof s.description === "string" ? `<small>${e(copy(plugin, s.description))}</small>` : "";
  const value = current !== undefined ? current : s.default;
  if (value !== undefined && !safeData(value)) throw new PluginError(422);
  const attr = `name="${name}"${required ? " required" : ""}`;
  if (Object.hasOwn(s, "const") || s.readOnly === true) {
    const fixed = Object.hasOwn(s, "const") ? s.const : value;
    if (fixed !== undefined && !safeData(fixed)) throw new PluginError(422);
    return `<div><small>${title}</small><pre>${e(JSON.stringify(fixed) ?? "—")}</pre></div>`;
  }
  const options = choices(s);
  if (options) {
    if (value !== undefined && !options.some((o) => JSON.stringify(o) === JSON.stringify(value))) {
      // Preserve numeric enum values when the descriptor has no number mapping.
      if (typeof value !== "number" || !Array.isArray(s.anyOf)) throw new PluginError(422);
      return `<label>${title} · JSON${help}<textarea rows="2" ${attr}>${value}</textarea></label>`;
    }
    if (options.length > 256 || !safeData(options)) throw new PluginError(422);
    const list = options
      .map((v, i) => {
        const shown =
          v === true ? gettext("Yes") : v === false ? gettext("No") : typeof v === "string" ? v : JSON.stringify(v);
        return `<option value="${i}"${JSON.stringify(v) === JSON.stringify(value) ? " selected" : ""}>${e(shown)}</option>`;
      })
      .join("");
    return `<label>${title}${help}<select ${attr}><option value="">${required ? gettext("Choose a value") : gettext("Not set")}</option>${list}</select></label>`;
  }
  if (s.type === "integer" || s.type === "number") {
    const min = typeof s.minimum === "number" ? ` min="${s.minimum}"` : "";
    const max = typeof s.maximum === "number" ? ` max="${s.maximum}"` : "";
    return `<label>${title}${help}<input type="number" step="${s.type === "integer" ? "1" : "any"}" ${attr}${min}${max} value="${typeof value === "number" ? value : ""}"></label>`;
  }
  if (s.type === "string") {
    const max =
      Number.isSafeInteger(s.maxLength) && Number(s.maxLength) > 0 ? Math.min(Number(s.maxLength), 131072) : 131072;
    const multi = s.format === "multiline" || (typeof value === "string" && /[\r\n]/.test(value));
    const text = typeof value === "string" ? e(value) : "";
    const control = multi
      ? `<textarea rows="4" ${attr} maxlength="${max}">${text}</textarea>`
      : `<input ${attr} type="${s.format === "email" ? "email" : "text"}" value="${text}" autocomplete="off" maxlength="${max}">`;
    return `<label>${title}${help}${control}</label>`;
  }
  return `<label class="pc-wide">${title} · JSON${help}<textarea rows="5" spellcheck="false" ${attr}>${e(value === undefined ? "" : JSON.stringify(value, null, 2))}</textarea></label>`;
}
export function controls(plugin: Installation, schema: ObjectMap, values: ObjectMap) {
  if (!safeData(values)) throw new PluginError(422);
  const items = fields(schema);
  // Avoid silently discarding data that has no visible control.
  if (Object.keys(values).some((key) => !items.some((f) => f.key === key))) throw new PluginError(422);
  return items.length
    ? `<div class="pc-grid">${items.map((f) => input(plugin, f, values[f.key])).join("")}</div>`
    : "";
}
export function one(form: FormData, name: string): string {
  const [v, ...more] = form.getAll(name);
  if (typeof v !== "string" || more.length) throw new PluginError(400);
  return v;
}
export function parseFields(schema: ObjectMap, form: FormData, previous: ObjectMap = {}): ObjectMap {
  if (!safeData(previous)) throw new PluginError(422);
  if (Object.keys(previous).some((k) => !isObject(schema.properties) || !Object.hasOwn(schema.properties, k)))
    throw new PluginError(422);
  const object: ObjectMap = Object.create(null) as ObjectMap;
  const allowedFields = new Set<string>();
  for (const f of fields(schema)) {
    const { schema: s, key, name, required } = f;
    if (Object.hasOwn(s, "const")) {
      object[key] = s.const;
      continue;
    }
    if (s.readOnly === true) {
      const value = previous[key] ?? s.default;
      if (value !== undefined) object[key] = value;
      continue;
    }
    allowedFields.add(name);
    const raw = one(form, name);
    if (!raw && !required && !(s.type === "string" && previous[key] === "")) continue;
    const names = choices(s);
    const previousValue = Object.hasOwn(previous, key) ? previous[key] : s.default;
    const options =
      names && Array.isArray(s.anyOf) && typeof previousValue === "number" && !names.includes(previousValue)
        ? undefined
        : names;
    if (options) {
      if (!/^(0|[1-9][0-9]*)$/.test(raw) || Number(raw) >= options.length) throw new PluginError(422);
      object[key] = options[Number(raw)];
    } else if (s.type === "string") object[key] = raw;
    else {
      try {
        object[key] = JSON.parse(raw) as unknown;
      } catch {
        throw new PluginError(422);
      }
    }
  }
  if ([...form.keys()].some((k) => k.startsWith("field_") && !allowedFields.has(k))) throw new PluginError(400);
  if (!safeData(object)) throw new PluginError(422);
  try {
    // Approved schemas only. Do not fetch references or materialize defaults in
    // a write. The matching Core release checks formats and semantic policies.
    if (
      !new Ajv2020({ strict: false, validateFormats: false, ownProperties: true, logger: false }).validate(
        schema,
        object,
      )
    )
      throw new PluginError(422);
  } catch {
    throw new PluginError(422);
  }
  return object;
}

export function results(plugin: Installation, schema: ObjectMap, result: unknown) {
  if (!isObject(result)) return safeData(result) ? `<pre>${e(JSON.stringify(result, null, 2))}</pre>` : "";
  const labels = isObject(schema.properties) ? schema.properties : {};
  const dynamic = !isObject(schema.properties) && schema.additionalProperties !== false;
  const rows = Object.entries(result).flatMap(([key, value]) => {
    const f = Object.hasOwn(labels, key) ? labels[key] : dynamic ? {} : undefined;
    if (sensitiveKey(key) || sensitiveText(key) || !safeData(value) || !isObject(f) || !allowed(f)) return [];
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return [`<dt>${e(caption(plugin, f, key))}</dt><dd><pre>${e(text)}</pre></dd>`];
  });
  return rows.length ? `<dl>${rows.join("")}</dl>` : `<p>${gettext("No displayable fields.")}</p>`;
}
