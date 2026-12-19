import { cookieValue, now, setCookie } from "./auth.js";
import type { Branding } from "./branding.js";

// Labels live in the catalogs; these maps only allowlist cookie values.
const themes = { system: 1, light: 1, dark: 1 };
const locales = { de: 1, en: 1, auto: 1 };

function choice<T extends object>(options: T, value: unknown): value is keyof T {
  return typeof value === "string" && Object.hasOwn(options, value);
}

export function preferences(request: Request, branding?: Branding) {
  const theme = cookieValue(request, "spitzli-theme");
  const locale = cookieValue(request, "spitzli-locale");
  return {
    theme: branding?.colorScheme === "light" ? "light" : choice(themes, theme) ? theme : "system",
    locale: choice(locales, locale) ? locale : "auto",
  };
}

export function preferenceCookies(form: FormData, branding?: Branding) {
  const theme = form.getAll("theme"), locale = form.getAll("locale");
  if (theme.length !== 1 || !choice(themes, theme[0]) || locale.length !== 1 || !choice(locales, locale[0])) return;
  if (branding?.colorScheme === "light" && theme[0] !== "light") return;
  const expires = now() + 365 * 86400;
  return [setCookie("spitzli-theme", theme[0], expires), setCookie("spitzli-locale", locale[0], expires)];
}
