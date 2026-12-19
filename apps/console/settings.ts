import type { ConsoleConfig, Fetch } from "./auth.js";
import { locales, preferences, themes } from "./preferences.js";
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
      if (fields.length) return `<p>Angemeldet als ${[...new Set(fields)].map(e).join(" · ")}</p>`;
    }
  } catch {
    // The profile is also accessible directly through the issuer below.
  }
  return '<p class="notice">Name und E-Mail-Adresse sind derzeit nicht verfügbar.</p>';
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
  return page("Kontoeinstellungen", `
    <section><form method="post" action="${e(path)}">
      ${session.csrf ? `<input type="hidden" name="csrf" value="${e(session.csrf)}">` : ""}
      <fieldset><legend>Darstellung</legend>
        ${radios("theme", config.branding?.colorScheme === "light" ? { light: themes.light } : themes, theme)}
      </fieldset>
      <fieldset><legend>Sprache ${help("Sprache", "Deine Auswahl wird in diesem Browser gespeichert.")}</legend>
        ${radios("locale", locales, locale)}
      </fieldset>
      <button type="submit">Speichern</button>
    </form></section>
    <section><h2>Konto &amp; Sicherheit</h2>
      ${await identity(config.issuer, session.accessToken, fetcher)}
      <nav aria-label="Konto bei ZITADEL">
        <a href="${profile}">Profil</a>
        <a href="${profile}?id=security">Passwort, MFA und Passkeys</a>
        <a href="${issuer}/ui/v2/login/accounts">Sitzungen in diesem Browser</a>
      </nav>
    </section>`, 200, { logout: session.csrf ? { csrf: session.csrf } : true });
}
