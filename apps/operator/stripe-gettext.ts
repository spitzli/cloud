import { context } from "../console/i18n.js";
import { de } from "./locale/de.js";

// The English msgid doubles as the fallback. Only translate application copy.
export function gettext(msgid: keyof typeof de): string {
  return context.getStore()?.locale === "de" ? de[msgid] ?? msgid : msgid;
}
