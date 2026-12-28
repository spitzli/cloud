import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { PLUGIN_DOCUMENT_PREFIX, PLUGIN_DOCUMENT_SUFFIX, UI_LIBRARY_VERSION, UI_STYLES, hasUnsafeInlineScript } from "@spitzli/ui/styles";

export const UI_PLUGIN_SCHEMA_VERSION = 1;
export const UI_PLUGIN_ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
export const UI_PLUGIN_DIGEST = /^[a-f0-9]{64}$/;

const RELEASE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ARTIFACT_ENTRY = /^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9][a-zA-Z0-9_.-]*\.html$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PAGE_BYTES = 512 * 1024;
const MAX_TOTAL_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_PROJECT = 9223372036854775807n;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type UiPageSlot = "operator_pages" | "account_pages";

type Contribution = Readonly<{
  plugin: string;
  id: string;
  title: string;
  translations?: Readonly<{ de: string }>;
}> & (
  Readonly<{ type: "link"; href: string }> | Readonly<{ type: "page"; src: string; releaseDigest: string }>
);

export type UiPanelContribution = Contribution & Readonly<{ slot: UiPageSlot; releaseDigest: string }>;
type ProjectContribution = Contribution & Readonly<{ slot: "project_tools" }>;
export type UiContribution = ProjectContribution | UiPanelContribution;

export type UiArtifact = Readonly<{
  html: string;
  scriptHash: string;
  styleHash: string;
}>;

export type UiPluginRegistry = Readonly<{
  origin?: string;
  forProject: (project: string) => readonly ProjectContribution[];
  forSlot: (slot: UiPageSlot) => readonly UiPanelContribution[];
  artifact: (sha256: string) => UiArtifact | undefined;
}>;

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (
    !value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))
  ) throw new Error(`Invalid UI plugin ${label}`);
  return value as Record<string, unknown>;
}

function list(value: unknown, limit: number, label: string): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > limit) {
    throw new Error(`Invalid UI plugin ${label}`);
  }
  return value;
}

function text(value: unknown, limit: number, label: string, match?: RegExp): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > limit * 2
    || value.trim() !== value || UNSAFE_TEXT.test(value)
    || [...value].length > limit || (match && !match.test(value))
  ) throw new Error(`Invalid UI plugin ${label}`);
  return value;
}

function panelSlot(value: unknown): UiPageSlot {
  if (value !== "operator_pages" && value !== "account_pages") throw new Error("Unsupported UI plugin panel slot");
  return value;
}

function translations(value: unknown): Readonly<{ de: string }> {
  const localized = object(value, ["de"], "translations");
  return Object.freeze({ de: text(localized.de, 80, "German title") });
}

function projectId(value: unknown): string {
  const id = text(value, 19, "project ID", /^[1-9][0-9]{0,18}$/);
  if (BigInt(id) > MAX_PROJECT) throw new Error("Invalid UI plugin project ID");
  return id;
}

function pageOrigin(value: unknown, consoleOrigin: string): string {
  const origin = text(value, 253, "artifact origin");
  const parsed = new URL(origin);
  const console = new URL(consoleOrigin);
  const hostname = parsed.hostname.replace(/\.$/, "");
  const consoleHostname = console.hostname.replace(/\.$/, "");
  const local = LOOPBACK.has(hostname) && LOOPBACK.has(consoleHostname);
  if (
    origin !== parsed.origin || hostname === consoleHostname
    || (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))
  ) throw new Error("UI plugin artifact origin needs a separate HTTPS hostname or distinct loopback host");
  return origin;
}

function safeLink(value: unknown): string {
  const parsed = new URL(text(value, 2048, "link", /^https:\/\/[^/@?#\s]+(?:[/?#]|$)/));
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("UI plugin links require a credential-free HTTPS URL");
  }
  return parsed.href;
}

function readBounded(path: string, limit: number): Buffer {
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw new Error("Invalid UI plugin file size or type");
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const length = readSync(file, buffer, offset, buffer.length - offset, null);
      if (!length) break;
      offset += length;
    }
    if (offset > limit) throw new Error("UI plugin file is too large");
    return buffer.subarray(0, offset);
  } finally {
    closeSync(file);
  }
}

function approvedBytes(path: string, limit: number, digest: string): Buffer {
  const bytes = readBounded(path, limit);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("UI plugin digest does not match the approved file");
  }
  return bytes;
}

function decode(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function artifactPath(directory: string, entry: string): string {
  const path = realpathSync(resolve(directory, entry));
  const child = relative(directory, path);
  if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`)) {
    throw new Error("UI plugin artifact must stay inside its release directory");
  }
  return path;
}

function loadArtifact(html: string): UiArtifact {
  if (!html.startsWith(PLUGIN_DOCUMENT_PREFIX) || !html.endsWith(PLUGIN_DOCUMENT_SUFFIX)) {
    throw new Error("UI plugin page must be built with the approved Spitzli UI library");
  }
  const script = html.slice(PLUGIN_DOCUMENT_PREFIX.length, -PLUGIN_DOCUMENT_SUFFIX.length);
  if (!script.trim() || hasUnsafeInlineScript(script)) {
    throw new Error("Invalid inline script in UI plugin page");
  }
  return Object.freeze({
    html,
    scriptHash: createHash("sha256").update(script).digest("base64"),
    styleHash: createHash("sha256").update(UI_STYLES).digest("base64"),
  });
}

/** Load deployment-approved UI releases once. Authorization still runs per request. */
export function loadUiPlugins(input: unknown, directory: string, consoleOrigin: string): UiPluginRegistry | undefined {
  if (input === undefined) return;
  const config = object(input, ["origin", "releases"], "configuration");
  const origin = config.origin === undefined ? undefined : pageOrigin(config.origin, consoleOrigin);
  const releases = list(config.releases, 32, "releases");
  const enabled = new Set<string>();
  const entries: { projects: Set<string>; contribution: ProjectContribution }[] = [];
  const panels: UiPanelContribution[] = [];
  const artifacts = new Map<string, UiArtifact>();
  let totalPageBytes = 0;

  for (const release of releases) {
    const approval = object(release, ["manifest", "sha256", "projects", "slots"], "release approval");
    const manifestFile = realpathSync(resolve(directory, text(approval.manifest, 512, "manifest path")));
    const digest = text(approval.sha256, 64, "manifest digest", UI_PLUGIN_DIGEST);
    const approvedProjects = approval.projects === undefined ? [] : list(approval.projects, 256, "project allowlist").map(projectId);
    const approvedSlots = approval.slots === undefined ? [] : list(approval.slots, 2, "panel slots").map(panelSlot);
    if (new Set(approvedSlots).size !== approvedSlots.length) throw new Error("Duplicate UI plugin panel slot");
    const projects = new Set(approvedProjects);
    if (projects.size !== approvedProjects.length) throw new Error("Duplicate UI plugin project ID");
    const bytes = approvedBytes(manifestFile, MAX_MANIFEST_BYTES, digest);
    const manifest = object(JSON.parse(decode(bytes)) as unknown, [
      "schemaVersion", "id", "version", "uiLibrary", "contributions",
    ], "manifest");
    if (manifest.schemaVersion !== UI_PLUGIN_SCHEMA_VERSION || manifest.uiLibrary !== UI_LIBRARY_VERSION) {
      throw new Error("Unsupported UI plugin manifest or Spitzli UI library version");
    }
    const plugin = text(manifest.id, 64, "ID", UI_PLUGIN_ID);
    text(manifest.version, 32, "version", RELEASE_VERSION);
    if (enabled.has(plugin)) throw new Error("Duplicate UI plugin ID");
    enabled.add(plugin);

    const ids = new Set<string>();
    for (const entry of list(manifest.contributions, 16, "contributions")) {
      const contribution = object(entry, ["id", "title", "translations", "slot", "type", "href", "artifact"], "contribution");
      const id = text(contribution.id, 64, "contribution ID", UI_PLUGIN_ID);
      const title = text(contribution.title, 80, "title");
      if (ids.has(id)) throw new Error("Duplicate UI plugin contribution ID");
      ids.add(id);
      const slot = contribution.slot === "project_tools" ? "project_tools" : panelSlot(contribution.slot);
      if (slot === "project_tools" ? !projects.size : !approvedSlots.includes(slot)) {
        throw new Error("Unapproved UI plugin slot");
      }
      const common = { plugin, id, title,
        ...(contribution.translations === undefined ? {} : { translations: translations(contribution.translations) }) };
      let item: Contribution;
      if (contribution.type === "link" && !Object.hasOwn(contribution, "artifact")) {
        const href = safeLink(contribution.href);
        item = { ...common, type: "link", href };
      } else if (contribution.type === "page" && !Object.hasOwn(contribution, "href")) {
        if (!origin) throw new Error("UI plugin page requires a separate artifact origin");
        const artifact = object(contribution.artifact, ["entry", "sha256"], "artifact");
        const entry = text(artifact.entry, 200, "artifact entry", ARTIFACT_ENTRY);
        const sha256 = text(artifact.sha256, 64, "artifact digest", UI_PLUGIN_DIGEST);
        const file = artifactPath(dirname(manifestFile), entry);
        const bytes = approvedBytes(file, MAX_PAGE_BYTES, sha256);
        if (!artifacts.has(sha256)) {
          totalPageBytes += bytes.length;
          if (totalPageBytes > MAX_TOTAL_PAGE_BYTES) throw new Error("UI plugin pages exceed the total byte limit");
          artifacts.set(sha256, loadArtifact(decode(bytes)));
        }
        item = { ...common, type: "page", src: `${origin}/ui/${sha256}/`, releaseDigest: digest };
      } else {
        throw new Error("Invalid UI plugin contribution type or fields");
      }
      if (slot === "project_tools") {
        entries.push({ projects, contribution: Object.freeze({ ...item, slot }) });
      } else {
        panels.push(Object.freeze({ ...item, slot, releaseDigest: digest }));
      }
    }
  }

  return Object.freeze({
    origin,
    forProject: (project: string) => entries
      .filter(entry => entry.projects.has(project))
      .map(entry => entry.contribution),
    forSlot: (slot: UiPageSlot) => panels.filter(entry => entry.slot === slot),
    artifact: (sha256: string) => artifacts.get(sha256),
  });
}
