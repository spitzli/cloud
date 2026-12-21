import type { DescService } from '@bufbuild/protobuf';
import { createClient, type Client, type ServiceImpl, type Transport } from '@connectrpc/connect';

/** A UI location, never a proof of permission to act in that scope. */
export type PluginScope =
  | { readonly kind: 'operator' | 'account'; readonly id?: string }
  | { readonly kind: 'project'; readonly id: string };

export type PluginAuth = {
  readonly subject: string;
  readonly permissions: readonly string[];
};

export type Setting = string | number | boolean | null | readonly Setting[] | PluginSettings;
export interface PluginSettings {
  readonly [key: string]: Setting;
}

export interface PluginContextOptions {
  readonly transport: Transport;
  /** Approved page IDs and local destinations resolved by the host router. */
  readonly routes?: Readonly<Record<string,string>>;
  readonly services?: readonly DescService[];
  readonly scope: PluginScope;
  readonly auth: PluginAuth;
  readonly capabilities?: readonly string[];
  /** A host-selected projection of public UI settings only. */
  readonly settings?: PluginSettings;
  readonly locale?: string;
  readonly theme?: 'light' | 'dark' | 'system';
}

export interface PluginContext extends Required<Omit<PluginContextOptions, 'transport' | 'routes' | 'services'>> {
  href(page: string): string | undefined;
  can(permission: string): boolean;
  supports(capability: string): boolean;
  client<S extends DescService>(service: S): Client<S>;
}

function copyScope({kind, id}: PluginScope): PluginScope {
  if (kind !== 'project' && kind !== 'operator' && kind !== 'account') throw new TypeError('Unknown plugin scope');
  if (id === undefined && kind !== 'project') return Object.freeze({kind});
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
    throw new TypeError('Expected a positive signed 64-bit decimal ID');
  }
  return Object.freeze({kind, id});
}

function labels(values: readonly string[]) {
  if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim())) {
    throw new TypeError('Expected a list of non-empty strings');
  }
  return Object.freeze([...new Set<string>(values)]);
}

function snapshot(value: Setting): Setting {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot));
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Expected JSON settings');
  }
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item)])));
}

/** Create one context per host session. The transport owns authentication and RPC routing. */
export function createPluginContext(options: PluginContextOptions): PluginContext {
  const {transport, auth, locale = 'en', theme = 'system'} = options;
  if (typeof auth.subject !== 'string' || !auth.subject.trim()) throw new TypeError('Missing subject');
  const routes = new Map(Object.entries(options.routes ?? {}));
  for (const [page, path] of routes) {
    if (!/^[a-z][a-z0-9.-]*$/.test(page) || !/^\/(?!\/)[a-zA-Z0-9_/-]*$/.test(path))
      throw new TypeError('Expected a local host route');
  }
  const allowed = options.services && new Set(options.services);
  const permissions = labels(auth.permissions);
  const capabilities = labels(options.capabilities ?? []);
  return Object.freeze({
    href: (page: string) => routes.get(page),
    auth: Object.freeze({subject: auth.subject, permissions}),
    scope: copyScope(options.scope),
    capabilities,
    settings: snapshot(options.settings ?? {}) as PluginSettings,
    locale,
    theme,
    can: (permission: string) => permissions.includes(permission),
    supports: (capability: string) => capabilities.includes(capability),
    client: <S extends DescService>(service: S) => {
      if (allowed && !allowed.has(service)) throw new TypeError('Service unavailable in this host');
      return createClient(service, transport);
    },
  });
}

/** Local Connect handlers implement the very same descriptor consumed by the UI. */
export interface SandboxDefinition<S extends DescService> {
  readonly id: string;
  readonly service: S;
  readonly scenarios: readonly string[];
  readonly create: (scenario: string) => Partial<ServiceImpl<S>>;
}

export function defineSandbox<S extends DescService>(
  {id, service, scenarios, create}: SandboxDefinition<S>,
): SandboxDefinition<S> {
  // The plugin ID follows the v1 UI manifest. Scenario names are local to this definition.
  if (id.length > 64 || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(id)) throw new TypeError('Invalid plugin ID');
  const names = labels(scenarios);
  if (!names.length || names.length !== scenarios.length) throw new TypeError('Expected distinct sandbox scenarios');
  return Object.freeze({
    id, service, scenarios: names,
    create(scenario: string) {
      if (!names.includes(scenario)) throw new RangeError('Unknown sandbox scenario');
      return create(scenario);
    },
  });
}
