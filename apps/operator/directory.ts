import { catalogHelp } from "./setup-help.js";
import type { ConsoleConfig } from "../console/auth.js";
import { escaping as e } from "../console/view.js";
import { installationId, type Installation } from "./plugin-client.js";
import { copy } from "./plugin-fields.js";
import { gettext as control } from "./plugin-gettext.js";
import { gettext as tr } from "./stripe-gettext.js";

// Built-in documentation only. An entry here confers no installation, grant or route.
// Repositories are curated locally. Never send a tenant's search to a registry.
type Entry = { id: string; name: string; description: string; repository?: string };

function groups(): { name: string; entries: Entry[] }[] {
  return [
    { name: tr("Databases and storage"), entries: [
      { id: "neon", name: "Neon", repository: "cloud-plugin/neon",
        description: tr("Connect an existing database and browse branches with a workspace Neon API key.") },
      { id: "postgres", name: "PostgreSQL", repository: "cloud-plugin/postgres",
        description: tr("Maintain retained databases and rotate credentials. New database orders are disabled.") },
      { id: "object-storage", name: "Object Storage", repository: "cloud-plugin/object-storage",
        description: tr("Manage private buckets and application keys with a project grant and an approved S3 connection.") },
      { id: "r2", name: "Cloudflare R2", repository: "cloud-plugin/cloudflare",
        description: tr("Manage buckets and lifecycle rules with a separate R2 provider and a scoped Cloudflare token.") },
      { id: "archives", name: "Protected Archives", repository: "cloud-plugin/archives",
        description: tr("Export authorized sources, logs and database snapshots with an archive runtime and project grant.") },
      { id: "tabularis", name: "Tabularis",
        description: tr("Open a database viewer with a dedicated origin, a Core ticket and the instance tunnel.") },
    ] },
    { name: tr("Compute and hosting"), entries: [
      { id: "lumaserv-compute", name: "LUMASERV Compute", repository: "cloud-plugin/lumaserv-compute",
        description: tr("View server status with a read-only HTTP connection and a project mapping.") },
      { id: "hosting", name: "Hosting", repository: "cloud-plugin/hosting",
        description: tr("Deploy and manage container applications with a registered cluster and project access.") },
      { id: "docker", name: "Docker", repository: "cloud-plugin/docker",
        description: tr("Run containers on a host with a configured Docker engine.") },
      { id: "kubernetes", name: "Kubernetes", repository: "cloud-plugin/kubernetes",
        description: tr("Run workloads with an approved cluster connection and namespace.") },
      { id: "rancher", name: "Rancher Fleet",
        description: tr("Reconcile a pinned Git repository with a registered Fleet target and a private Rancher token.") },
      { id: "app-domains", name: "App Domains", repository: "cloud-plugin/app-domains",
        description: tr("Reserve hostnames and reconcile routes after verifying DNS ownership.") },
      { id: "hetzner-dns", name: "Hetzner DNS", repository: "cloud-plugin/hetzner",
        description: tr("Manage DNS records with the DNS provider, a zone and a scoped project token.") },
    ] },
    { name: tr("Builds and source code"), entries: [
      { id: "github-repository", name: "GitHub Repository", repository: "cloud-plugin/github-repository",
        description: tr("Resolve commits and fetch source archives with an approved GitHub App installation.") },
      { id: "buildkit", name: "BuildKit", repository: "cloud-plugin/buildkit",
        description: tr("Build container images from Git with a configured BuildKit worker.") },
    ] },
    { name: tr("Mail, content and events"), entries: [
      { id: "mail", name: "Mail", repository: "cloud-plugin/mail",
        description: tr("Manage mail domains and mailboxes after configuring delivery and gateway access.") },
      { id: "mail-relay", name: "Mail Relay", repository: "cloud-plugin/mail-relay",
        description: tr("Submit outgoing mail through an approved relay with a scoped sender identity.") },
      { id: "managed-cms", name: "Managed CMS", repository: "spitzli/cloud-plugin-managed-cms",
        description: tr("Edit pages and media with an isolated CMS instance and an authorized project connection.") },
      { id: "rabbitmq", name: "RabbitMQ", repository: "cloud-plugin/rabbitmq",
        description: tr("Publish Core events to a durable queue with a configured RabbitMQ connection.") },
    ] },
    { name: tr("Project tools"), entries: [
      { id: "example.projectstatus.v1", name: "Project Status", repository: "cloud-plugin/project-status",
        description: tr("Publish a status message with a pinned provider release and a project grant.") },
      { id: "example.release-checklist", name: "Release Checklist", repository: "cloud-plugin/release-checklist",
        description: tr("Use a local checklist after approving its UI release and project scope.") },
    ] },
  ];
}

function controls(p: Installation): string {
  const state = {
    available: control("Available"), active: control("Active"),
    disabled: control("Disabled"), uninstalled: control("Uninstalled"),
  }[p.state];
  const scope = {
    installation: control("Installation"), organization: control("Organization"),
    workspace: control("Workspace"), project: control("Project"), app: control("Application"),
  }[p.scope.kind];
  const tab = p.state === "disabled" ? "?tab=configuration" : p.state === "active" ? "?tab=actions" : "";
  const action = p.state === "disabled" ? control("Settings") : p.state === "active" ? control("Actions")
    : p.state === "available" ? tr("Review installation") : control("Overview");
  return `<div class="pc-header"><span class="pc-state" data-state="${e(p.state)}">${e(state)}</span>
    <small>${e(scope ?? p.scope.kind)} ${e(p.scope.id ?? "")} · ${e(p.version)}</small>
    <a href="/plugins/control/${p.id}${tab}">${e(action)} · ${p.id}</a></div>`;
}

function row(entry: Entry, matches: Installation[], known: boolean) {
  const guide = catalogHelp(entry.id);
  const source = entry.repository
    ? `<a href="https://github.com/${entry.repository}" target="_blank" rel="noopener noreferrer">${tr("Source and setup")} ↗</a>`
    : "";
  const status = matches.length ? matches.map(controls).join("")
    : `<small>${known ? tr("No approved installation") : tr("Installation status unknown")}</small>`;
  return `<article data-directory-entry><div class="pc-item"><div>
    <strong>${e(entry.name)}</strong><small>${e(entry.description)}</small>${status}
    </div><div>${source}${guide ? `<div>${guide}</div>` : ""}</div></div></article>`;
}

// The optional argument comes from the same authorized Core read as installationLinks.
// Undefined means discovery failed or is unavailable, an empty array means no approvals.
export function directory(config: ConsoleConfig, installations?: readonly Installation[]): string {
  const catalog = groups();
  const byPlugin = new Map<string, Installation[]>();
  for (const p of installations ?? []) {
    if (!installationId(p.id)) continue;
    const items = byPlugin.get(p.plugin) ?? [];
    items.push(p);
    byPlugin.set(p.plugin, items);
  }
  const known = new Set(catalog.flatMap(group => group.entries.map(entry => entry.id)));
  const native = new Set(config.managedServices ?? []);
  if (config.billingInstallation) native.add("billing");
  if (config.stripePlugin) native.add("stripe");
  const extra: Entry[] = [];
  for (const [id, items] of byPlugin) {
    if (known.has(id) || native.has(id)) continue;
    const first = items[0]!;
    extra.push({ id, name: copy(first, first.title), description: id });
  }
  if (extra.length) catalog.unshift({ name: tr("Other approved plugins"), entries: extra });
  const count = catalog.reduce((sum, group) => sum + group.entries.length, 0);
  return `<section class="pc-panel"><details data-plugin-directory><summary>${tr("Plugin directory")} · ${count}</summary>
    <p class="notice">${tr("Source links open setup instructions. Installation controls appear only for releases approved by Core.")}</p>
    <div hidden data-directory-search><label>${tr("Search plugins")}<input type="search" autocomplete="off"></label></div>
    <p class="notice" role="status" hidden data-directory-empty>${tr("No matching plugins.")}</p>
    ${catalog.map(group => `<div data-directory-group><h3>${e(group.name)}</h3>
      ${group.entries.map(entry => row(entry, byPlugin.get(entry.id) ?? [], installations !== undefined)).join("")}</div>`).join("")}
    <a href="https://github.com/orgs/cloud-plugin/repositories" target="_blank" rel="noopener noreferrer">${tr("Browse plugin repositories")} ↗</a>
  </details></section>`;
}

function installDirectory() {
  const root = document.querySelector("[data-plugin-directory]");
  const label = root?.querySelector<HTMLElement>("[data-directory-search]");
  const input = label?.querySelector("input");
  const empty = root?.querySelector<HTMLElement>("[data-directory-empty]");
  if (!root || !label || !input || !empty) return;
  label.hidden = false;
  const groups = Array.from(root.querySelectorAll<HTMLElement>("[data-directory-group]"), group => ({
    group, category: group.querySelector("h3")?.textContent?.toLowerCase() ?? "",
    rows: Array.from(group.querySelectorAll<HTMLElement>("[data-directory-entry]"), item => ({
      item, words: item.textContent?.toLowerCase() ?? "",
    })),
  }));
  function filter() {
    const terms = input!.value.trim().toLowerCase().split(/\s+/);
    let matches = 0;
    for (const { group, category, rows } of groups) {
      for (const { item, words } of rows) {
        item.hidden = !terms.every(term => category.includes(term) || words.includes(term));
      }
      group.hidden = rows.every(({ item }) => item.hidden);
      if (!group.hidden) matches++;
    }
    empty!.hidden = matches > 0;
  }
  input.addEventListener("input", filter);
  filter();
}

export const directoryScript = "\n;(" + installDirectory.toString() + ")();";
