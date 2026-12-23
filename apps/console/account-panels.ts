import { gettext } from "../operator/stripe-gettext.js";
import type { Organization } from "./account-view.js";
import type { ConsoleConfig, Fetch } from "./auth.js";
import { customerBilling } from "./billing.js";
import { context, t } from "./i18n.js";
import { selfService, updateSecurity as changeSecurity } from "./self-service.js";
import { fail, id } from "./view.js";

type OrganizationConfig = Pick<ConsoleConfig, "customerBilling">;
export type OrganizationPanel = Readonly<{
  plugin: string;
  segment: string;
  icon: string;
  title: () => string;
  description: () => string;
  permits: (role: Organization["role"]) => boolean;
  render: (org: Organization, fetcher: Fetch, form?: FormData) => Promise<Response>;
}>;

type PersonalPanel = Readonly<{
  plugin: string;
  path: (session: Parameters<typeof selfService>[1]) => string;
  title: () => string;
  render: typeof selfService;
  submit: typeof changeSecurity;
}>;

// These handlers are trusted application code. A release manifest cannot select one.
export const personalSecurity: PersonalPanel = {
  plugin: "zitadel",
  path: session => session.csrf !== undefined ? "/settings" : "/account/settings",
  title: () => t("accountSecurity"),
  render: selfService,
  submit: changeSecurity,
};

export const updateSecurity: typeof changeSecurity = async (config, session, fetcher, path, form) => {
  if (path !== personalSecurity.path(session)) return fail(403, true);
  return personalSecurity.submit(config, session, fetcher, path, form);
};

export function organizationPanels({ customerBilling: billing }: OrganizationConfig): readonly OrganizationPanel[] {
  const panels: OrganizationPanel[] = [];
  if (billing) panels.push({
    plugin: "billing",
    segment: "billing",
    icon: "usage",
    title: () => gettext("Billing"),
    description: () => gettext("Subscriptions and billing history"),
    permits: role => role === "owner",
    render: (org, fetcher, form) => customerBilling(billing, fetcher, org, form),
  });
  return panels;
}

export function organizationLinks(panels: readonly OrganizationPanel[], org: Pick<Organization, "id" | "role">) {
  if (!id(org.id)) return [];
  return panels.filter(panel => panel.permits(org.role)).map(panel => ({
    href: `/account/organizations/${org.id}/${panel.segment}`,
    title: panel.title(), description: panel.description(), icon: panel.icon,
  }));
}

// Keep the owner check request-local. Never derive authority from a URL or a submitted field.
export function withOrganization<T>(org: Organization, render: () => T): T {
  const shell = context.getStore();
  if (!shell || shell.operator) return render();
  const organizationOwner = org.role === "owner" && id(org.id) ? org.id : undefined;
  return context.run({ ...shell, organizationOwner }, render);
}

export function accountNavigation(config: ConsoleConfig, path: string): Array<[string, string, string]> {
  const shell = context.getStore();
  const owner = shell?.organizationOwner;
  if (!shell?.accounts || shell.operator || !id(owner) || shell.path !== path) return [];
  const base = `/account/organizations/${owner}`;
  if (path !== base && !path.startsWith(base + "/")) return [];
  return organizationLinks(organizationPanels(config), { id: owner, role: "owner" })
    .map(link => [link.href, link.icon, link.title]);
}
