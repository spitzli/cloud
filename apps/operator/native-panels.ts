import { infrastructurePanels } from "./infrastructure.js";
import { sameSecret, type ConsoleConfig, type Fetch } from "../console/auth.js";
import { t } from "../console/i18n.js";
import { tokenFile } from "../console/service-token.js";
import { billingPanel, billingPath } from "./billing.js";
import { identitySettings } from "./identity.js";
import { stripeCallback, stripePanel, stripePath } from "./stripe.js";
import { gettext } from "./stripe-gettext.js";

type Session = { accessToken: string; csrf: string };
type Context = { config: ConsoleConfig; fetcher: Fetch; request: Request; session: Session };
type Nav = [string, string, string];
export type NativeRow = {
  group: "finance" | "services";
  title: string;
  copy: string;
  icon: "zitadel" | "invoice" | "stripe" | "hetzner" | "cloudflare" | "vm";
  label: string;
  path: string;
  status?: string;
};

// Only host code registers executable handlers. A release manifest cannot name
// an adapter, change its audience, or opt into privileged request credentials.
type Panel = {
  path: string;
  apiPath?: string;
  catalogPath?: string;
  helperPaths?: string[];
  enabled: (config: ConsoleConfig) => boolean;
  english: (config: ConsoleConfig) => boolean;
  navigation: (config: ConsoleConfig) => [string, string] | undefined;
  inventory: (config: ConsoleConfig) => Omit<NativeRow, "path" | "status"> | undefined;
  status?: (config: ConsoleConfig, fetcher: Fetch, token: string) => Promise<string>;
} & (
  | { kind: "selfValidated"; handle: (ctx: Context) => Promise<Response> }
  | {
    kind: "form";
    stepUp?: true;
    callback?: string;
    handle: (ctx: Context, form?: FormData, proof?: string) => Promise<Response>;
  }
);

const always = () => true;

async function readStatus(fetcher: Fetch, url: string, token: string) {
  const response = await fetcher(url, {
    headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("Status unavailable");
  return await response.json() as { configured?: boolean; authorized?: boolean; connect?: boolean; policy?: { enabled?: boolean } | null };
}

const panels: readonly Panel[] = [
  {
    path: "/identity",
    kind: "selfValidated",
    enabled: always,
    english: config => !!config.managedServices,
    navigation: config => [config.managedServices?.includes("zitadel") ? "zitadel" : "security", t("identity")],
    inventory: config => config.managedServices?.includes("zitadel") ? {
      group: "services", title: "ZITADEL", icon: "zitadel",
      copy: gettext("Sign-in, customer invitations and account security"), label: gettext("Identity"),
    } : undefined,
    handle: ({ config, fetcher, request, session }) => identitySettings(config, fetcher, request, session, sameSecret),
  },
  {
    path: billingPath,
    kind: "form",
    stepUp: true,
    enabled: always,
    english: always,
    navigation: config => config.billingInstallation ? ["usage", gettext("Billing")] : undefined,
    inventory: () => ({
      group: "finance", title: gettext("Billing"), icon: "invoice",
      copy: gettext("Plans, subscriptions, invoices and limits"), label: gettext("Manage"),
    }),
    status: async (config, fetcher, token) => {
      const info = await readStatus(fetcher, config.coreOrigin + "/v1/operator/billing/policy", token);
      return info.policy?.enabled ? gettext("Policy approved") : gettext("Disabled");
    },
    handle: ({ config, fetcher, request, session }, form, proof) => billingPanel(config, fetcher, request, session, proof, form),
  },
  {
    path: stripePath,
    kind: "form",
    callback: stripeCallback,
    enabled: config => !!config.stripePlugin,
    english: always,
    navigation: config => config.stripePlugin ? ["stripe", "Stripe"] : undefined,
    inventory: () => ({
      group: "finance", title: gettext("Stripe sandbox"), icon: "stripe",
      copy: gettext("Test payments, checkout and payment details"), label: gettext("Manage"),
    }),
    status: async (config, fetcher) => {
      const plugin = config.stripePlugin;
      if (!plugin) throw new Error("Stripe unavailable");
      const info = await readStatus(fetcher, plugin.origin + "/billing/status", await tokenFile(plugin.tokenFile));
      if (info.configured === false) return gettext("Setup required");
      if (!info.connect) return gettext("Direct API key");
      return info.authorized ? gettext("Connected") : gettext("Not connected");
    },
    handle: ({ config, fetcher, request, session }, form) => stripePanel(config, fetcher, request, session, form),
  },
  {
    kind:"selfValidated",path:"/plugins/stripe/settings.json",
    enabled:c=>!!c.stripeLive && !!c.stripePlugin,english:always,
    navigation:()=>undefined,inventory:()=>undefined,
    handle:({config,fetcher,request,session})=>stripePanel(config,fetcher,request,session),
  },
  ...infrastructurePanels,
];

export function nativePanel(config: ConsoleConfig, path: string) {
  return panels.find(panel => panel.enabled(config) &&
    (panel.path === path || panel.apiPath === path || panel.catalogPath === path || (config.cloudflareLive && panel.helperPaths?.includes(path)) || (panel.kind === "form" && panel.callback === path)));
}

export function nativeNavigation(config: ConsoleConfig): Nav[] {
  const links: Nav[] = [];
  for (const panel of panels) {
    if (!panel.enabled(config)) continue;
    const nav = panel.navigation(config);
    if (nav) links.push([panel.path, ...nav]);
  }
  return links;
}

export async function nativeInventory(config: ConsoleConfig, fetcher: Fetch, token: string, allowed?:(path:string)=>boolean) {
  return Promise.all(panels.flatMap(panel => {
    if(allowed&&!allowed(panel.path))return [];
    if (!panel.enabled(config)) return [];
    const metadata = panel.inventory(config);
    if (!metadata) return [];
    const item: NativeRow = { ...metadata, path: panel.path };
    if (!config.billingInstallation || !panel.status) return [Promise.resolve(item)];
    return [panel.status(config, fetcher, token)
      .catch(() => gettext("Status unavailable"))
      .then(status => ({ ...item, status }))];
  }));
}
