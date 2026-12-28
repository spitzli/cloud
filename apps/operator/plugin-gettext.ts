import { context } from "../console/i18n.js";
import { de } from "./locale/plugins/de.js";

// The host domain is independent of every installation's release catalog.
export function gettext(msgid: keyof typeof de): string {
  return context.getStore()?.locale === "de" ? (de[msgid] ?? msgid) : msgid;
}
