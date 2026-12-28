import { AsyncLocalStorage } from "node:async_hooks";
import type { Branding } from "./branding.js";
import { de } from "./de.js";
import { en } from "./en.js";

const messages = { de, en };
export type Locale = keyof typeof messages;
export type MessageKey = keyof typeof de;

export type Shell = {
  path: string; icons: string; theme: string; operator: boolean; accounts: boolean; updates: boolean;
  branding?: Branding; locale: Locale;
  operatorPermissions?: ReadonlySet<string>;
  operatorAccess?: (href:string)=>boolean;
  scriptVersion?: string;
  organizationOwner?: string;
  pluginNavigation?: () => Array<[string,string,string]>;
  panelLinks?: ReadonlyArray<{ plugin: string; path: string; title: string }>;
};
export const context = new AsyncLocalStorage<Shell>();

export function requestLocale(headers: Headers, fallback: Locale = "de"): Locale {
  const cookie = headers.get("cookie")?.match(/(?:^|;)\s*spitzli-locale=([^;]*)/)?.[1]?.trim();
  if (cookie === "de" || cookie === "en") return cookie;

  // Ignore unsupported ranges and q=0. Equal weights preserve browser order.
  let best = 0;
  let selected = fallback;
  for (const range of headers.get("accept-language")?.split(",") ?? []) {
    const match = /^(de|en)(?:-[a-z0-9]{1,8})*(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(range.trim());
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    if (weight > best) {
      best = weight;
      selected = match[1]!.toLowerCase() === "en" ? "en" : "de";
    }
  }
  return selected;
}

export function locale(): Locale {
  return context.getStore()?.locale ?? "de";
}

// Returns plain text. Escape dynamic values at the HTML boundary.
export function t(key: MessageKey, params?: Record<string, string>): string {
  const text = messages[locale()][key];
  return params ? text.replace(/\{(\w+)\}/g, (token, name: string) => params[name] ?? token) : text;
}

const numbers = {
  de: new Intl.NumberFormat("de", { maximumSignificantDigits: 21 }),
  en: new Intl.NumberFormat("en", { maximumSignificantDigits: 21 }),
};

export function formatNumber(value: number) {
  return numbers[locale()].format(value);
}

/** Render-only capability hints. Core and the operator request gate enforce actions. */
export function operatorCan(permission:string){
  return context.getStore()?.operatorPermissions?.has(permission) ?? true;
}
