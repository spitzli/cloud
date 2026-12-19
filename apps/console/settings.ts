import type { ConsoleConfig, Fetch } from "./auth.js";
import { t } from "./i18n.js";
import { preferences } from "./preferences.js";
import { escaping as e, help, page } from "./view.js";

// Sessions contain only the access token for this lookup. Missing profile
// scopes or an unavailable issuer must not block local preferences or logout.
async function identity(issuer: string, token: string, fetcher: Fetch) {
  try {
    const response = await fetcher(issuer + "/oidc/v1/userinfo", {
      headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (response.ok) {
      const user = await response.json() as { name?: unknown; preferred_username?: unknown; email?: unknown };
      const name = typeof user.name === "string" ? user.name : user.preferred_username;
      const fields = [name, user.email].filter((v): v is string => typeof v === "string" && !!v.trim());
      if (fields.length) return `<p>${e(t("signedInAs", { who: [...new Set(fields)].join(" · ") }))}</p>`;
    }
  } catch {
    // The profile is also accessible directly through the issuer below.
  }
  return `<p class="notice">${e(t("profileUnavailable"))}</p>`;
}

function radios(name: string, options: Record<string, string>, selected: string) {
  return Object.entries(options).map(([value, label]) =>
    `<label><input type="radio" name="${name}" value="${value}"${value === selected ? " checked" : ""}>${label}</label>`).join("");
}

export async function settingsPage(request: Request, config: ConsoleConfig, fetcher: Fetch,
  session: { accessToken: string; csrf?: string }) {
  const { theme, locale } = preferences(request, config.branding);
  const issuer = e(config.issuer);
  const profile = issuer + "/ui/console/users/me";
  const path = new URL(request.url).pathname;
  const themes = { system: t("themeSystem"), light: t("themeLight"), dark: t("themeDark") };
  const locales = { de: "Deutsch", en: "English", auto: t("localeBrowser") };
  return page(t("accountSettings"), `
    <section><form method="post" action="${e(path)}">
      ${session.csrf ? `<input type="hidden" name="csrf" value="${e(session.csrf)}">` : ""}
      <fieldset><legend>${e(t("appearance"))}</legend>
        ${radios("theme", config.branding?.colorScheme === "light" ? { light: themes.light } : themes, theme)}
      </fieldset>
      <fieldset><legend>${e(t("language"))} ${help(t("language"), t("languagePreferenceHelp"))}</legend>
        ${radios("locale", locales, locale)}
      </fieldset>
      <button type="submit">${e(t("save"))}</button>
    </form></section>
    <section><h2>${e(t("accountSecurity"))}</h2>
      ${await identity(config.issuer, session.accessToken, fetcher)}
      <nav aria-label="${e(t("identityAccount"))}">
        <a href="${profile}">${e(t("profile"))}</a>
        <a href="${profile}?id=security">${e(t("passwordMfaPasskeys"))}</a>
        <a href="${issuer}/ui/v2/login/accounts">${e(t("browserSessions"))}</a>
      </nav>
    </section>`, 200, { logout: session.csrf ? { csrf: session.csrf } : true });
}
