import { escaping as e } from "../console/view.js";
import { gettext as tr } from "./stripe-gettext.js";

// Fixed destinations only. Never include a tenant, token, or return URL.
function link(url: string, label: string) {
  return `<a href="${e(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${e(label)} <span aria-hidden="true">↗</span></a>`;
}

const hetznerGuide = "https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/";

export function catalogHelp(plugin: string) {
  switch (plugin) {
    case "neon": return link("https://neon.com/docs/manage/api-keys", tr("Create a Neon API key"));
    case "r2": return link("https://developers.cloudflare.com/r2/api/tokens/", tr("Create R2 credentials"));
    case "github-repository": return link("https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app", tr("Register a GitHub App"));
    case "hetzner-dns": return link(hetznerGuide, tr("Create a project token"));
    default: return "";
  }
}

export function setupHelp(field: "cloudflare" | "zone" | "hetzner" | "bootstrap" | "connect" | "key" | "webhook") {
  function hint(text: string, ...links: string[]) {
    return `<div class="notice" id="help-${field}">${text ? e(text) + " " : ""}${links.join(" · ")}</div>`;
  }
  switch (field) {
    case "cloudflare":
      return hint(tr("Select Create Token and limit access to the target zone. Grant Zone Read and DNS Edit. Add Cloudflare Tunnel Edit only for tunnels."),
        link("https://dash.cloudflare.com/?to=/:account/settings/profile/api-tokens", tr("Create a Cloudflare token")),
        link("https://developers.cloudflare.com/fundamentals/api/get-started/create-token/", tr("Token guide")));
    case "zone":
      return hint("", link("https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/", tr("Find the zone ID")));
    case "hetzner":
      return hint(tr("Open the target project and choose Security > API tokens > Generate API token. Select Read & Write to manage servers."),
        link("https://console.hetzner.com/", tr("Open Hetzner Console")), catalogHelp("hetzner-dns"));
    case "bootstrap":
      return hint("", link("https://docs.k3s.io/upgrades/manual", tr("K3s release channels")),
        link("https://github.com/helm/helm/releases", tr("Helm releases and checksums")));
    case "connect":
      return hint(tr("For OAuth, register the callback URL below in your platform settings."),
        link("https://dashboard.stripe.com/settings/connect/onboarding-options/oauth", tr("Open Connect settings")));
    case "key":
      return hint(tr("Select the correct sandbox and use a secret or restricted key starting with sk_test_ or rk_test_."),
        link("https://dashboard.stripe.com/apikeys", tr("Manage Stripe API keys")));
    case "webhook":
      return hint(tr("Add the endpoint below in the same sandbox and copy its signing secret starting with whsec_."),
        link("https://dashboard.stripe.com/webhooks", tr("Set up a webhook")));
  }
}
