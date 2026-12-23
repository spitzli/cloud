// Private server-side SDK. No browser tokens or public SDK exports.
import { randomBytes } from "node:crypto";

type Obj = Record<string, unknown>;
export type Action = {
  name: string;
  title: string;
  permission: string;
  write: boolean;
  inputSchema: Obj;
  outputSchema: Obj;
};
export type Release = {
  digest: string;
  version: string;
  settingsSchema: Obj;
  secretSlots: string[];
  secretAliases: string[];
};
export type Requirement = { name: string; kind: string; multiple: boolean; optional: boolean; choices: string[] };
export type Installation = Release & {
  id: string;
  plugin: string;
  title: string;
  state: "available" | "active" | "disabled" | "uninstalled";
  scope: { kind: string; id?: string };
  revision: number;
  settings: Obj;
  secrets: Record<string, string>;
  grants: string[];
  permissions: string[];
  dependencies: Record<string, string[]>;
  requirements: Requirement[];
  actions: Action[];
  releases: Release[];
  ui: { domain: string; translations: { de?: Record<string, string> } };
};
export type Command = { operationId: string; revision: number } & (
  | { method: "install"; digest: string }
  | { method: "activate"; grants: string[] }
  | { method: "disable" | "uninstall" | "diagnostics" }
  | { method: "configure"; settings: Obj; secrets: Record<string, string> }
  | { method: "upgrade"; digest: string; settings: Obj; secrets: Record<string, string> }
  | { method: "bind"; dependencies: Record<string, string[]> }
  | { method: "invoke"; action: string; input: Obj }
);
export type Reply = { revision: number; result: unknown };
export type Method = Command["method"];
export const methods: readonly Method[] = [
  "install",
  "activate",
  "disable",
  "uninstall",
  "configure",
  "upgrade",
  "bind",
  "invoke",
  "diagnostics",
];
export const operationId = () => randomBytes(16).toString("hex");
export const installationId = (v: unknown): v is string =>
  typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v) && BigInt(v) <= 9223372036854775807n;
export const isObject = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v && v.length <= 512 && !/\p{Cc}/u.test(v);
const slug = (v: unknown): v is string =>
  text(v) && v.length <= 96 && /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/.test(v);
const list = (v: unknown): v is string[] => Array.isArray(v) && v.every(text) && new Set(v).size === v.length;
const revision = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const release = (v: Obj): v is Obj & Release =>
  text(v.version) &&
  text(v.digest) &&
  /^[a-f0-9]{64}$/.test(v.digest) &&
  isObject(v.settingsSchema) &&
  list(v.secretSlots) &&
  list(v.secretAliases);

export function installation(v: unknown): v is Installation {
  if (
    !isObject(v) ||
    !release(v) ||
    !installationId(v.id) ||
    !slug(v.plugin) ||
    !text(v.title) ||
    !revision(v.revision) ||
    typeof v.state !== "string" ||
    !["available", "active", "disabled", "uninstalled"].includes(v.state) ||
    !isObject(v.scope) ||
    !text(v.scope.kind) ||
    !["installation", "organization", "workspace", "project", "app"].includes(v.scope.kind) ||
    (v.scope.kind === "installation" ? v.scope.id != null : !installationId(v.scope.id)) ||
    !isObject(v.ui) ||
    v.ui.domain !== v.plugin ||
    !isObject(v.ui.translations) ||
    !isObject(v.settings) ||
    !isObject(v.secrets) ||
    !Object.values(v.secrets).every(text) ||
    !list(v.grants) ||
    !list(v.permissions) ||
    !isObject(v.dependencies) ||
    !Object.values(v.dependencies).every(list)
  )
    return false;
  const de = v.ui.translations.de;
  if (
    de !== undefined &&
    (!isObject(de) || !Object.values(de).every((s) => typeof s === "string" && s.length <= 4096))
  )
    return false;
  return (
    Array.isArray(v.actions) &&
    v.actions.every(
      (a: unknown): a is Action =>
        isObject(a) &&
        slug(a.name) &&
        text(a.permission) &&
        text(a.title) &&
        typeof a.write === "boolean" &&
        isObject(a.inputSchema) &&
        isObject(a.outputSchema),
    ) &&
    new Set(v.actions.map((a) => a.name)).size === v.actions.length &&
    Array.isArray(v.requirements) &&
    v.requirements.every(
      (r: unknown): r is Requirement =>
        isObject(r) &&
        text(r.name) &&
        text(r.kind) &&
        typeof r.multiple === "boolean" &&
        typeof r.optional === "boolean" &&
        list(r.choices) &&
        r.choices.every(installationId),
    ) &&
    new Set(v.requirements.map((r) => r.name)).size === v.requirements.length &&
    Array.isArray(v.releases) &&
    v.releases.every((r: unknown): r is Release => isObject(r) && release(r)) &&
    new Set(v.releases.map((r) => r.digest)).size === v.releases.length
  );
}

export class PluginError extends Error {
  status: number;
  constructor(status: number) {
    super("Plugin request failed (" + status + ")");
    this.status = status;
  }
}
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type ClientOptions = { origin: string; accessToken: string; stepUp?: string; fetcher?: Fetch };

export function operatorClient({ origin, accessToken, stepUp, fetcher = fetch }: ClientOptions) {
  const url = new URL(origin);
  if (
    !accessToken ||
    url.origin !== origin ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new PluginError(400);
  const api = origin + "/v1/operator/plugin-control";
  async function send(path: string, body?: Obj, elevated = false): Promise<unknown> {
    if (elevated && !stepUp) throw new PluginError(403);
    const headers: Record<string, string> = { authorization: "Bearer " + accessToken };
    if (body) headers["content-type"] = "application/json";
    if (elevated) headers["x-spitzli-step-up"] = stepUp!;
    try {
      const response = await fetcher(api + path, {
        method: body ? "POST" : "GET",
        headers,
        body: body && JSON.stringify(body),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(body ? 65_000 : 6000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new PluginError(response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof PluginError) throw error;
      throw new PluginError(503);
    }
  }
  async function catalog(): Promise<Installation[]> {
    const data = await send("/catalog");
    if (
      !isObject(data) ||
      !Array.isArray(data.items) ||
      !data.items.every(installation) ||
      data.items.length !== new Set(data.items.map((item) => item.id)).size
    )
      throw new PluginError(503);
    return data.items;
  }
  async function execute(id: string, command: Command): Promise<Reply> {
    const { method, ...body } = command;
    if (
      !installationId(id) ||
      !methods.includes(method) ||
      !revision(body.revision) ||
      typeof body.operationId !== "string" ||
      !/^[a-f0-9]{32}$/.test(body.operationId)
    )
      throw new PluginError(400);
    const reply = await send("/" + id + "/" + method, body, method !== "invoke" && method !== "diagnostics");
    if (!isObject(reply) || !revision(reply.revision) || !Object.hasOwn(reply, "result"))
      throw new PluginError(503);
    return reply as Reply;
  }
  return { catalog, execute, openapi: () => send("/openapi.json") };
}
