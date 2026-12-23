import { pageQuery, type PageOptions } from './pagination.js';

/** Account-authenticated IAM policies on organizations, workspaces and projects. */
export type IamResource = {
  scope: 'organizations' | 'workspaces' | 'projects';
  id: string;
};
export type IamEffect = 'allow' | 'deny';
export type IamBinding = {
  principal: string;
  /** A catalog role for Allow, or a permission for Deny. */
  grant: string;
  /** Optional absolute Unix time in seconds for Allow. */
  expiresAt?: number;
  tag?: { key: string; value: string };
};
export type ProjectIamTags = { etag: string; tags: Record<string, string> };
export type IamPolicy = { etag: string; bindings: IamBinding[] };
export type InheritedIamPolicy = { scope: IamResource['scope']; resourceId: string; effect: IamEffect; policy: IamPolicy };
export type IamProjects = { items: { id: string; name?: string; icon: string }[]; nextCursor?: string };
export type PermissionDecision = {
  permission: string;
  allowed: boolean;
  reason: 'allowed' | 'deny_policy' | 'no_grant' | 'unsupported_permission';
};
export type CustomIamRole = { id: string; title: string; permissions: string[]; revision: number; disabled: boolean };
export type IamGroup = { id: string; name: string; etag: string; members: string[] };
export type IamGroups = { items: IamGroup[]; nextCursor?: string };
export type IamOptions = {
  roles: { id: string; title: string; permissions: string[] }[];
  permissions: string[];
  grantablePermissions: string[];
};

export class IamError extends Error {
  constructor(public readonly status: number, public readonly requestId: string | null) {
    super(`IAM request returned HTTP ${status}`);
  }
}

export function iamClient(baseUrl: string, options: {
  accessToken: () => string | Promise<string>;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
  const base = new URL(baseUrl);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && local))) {
    throw new TypeError('Expected an HTTPS origin or loopback HTTP origin');
  }
  const transport = options.fetch ?? globalThis.fetch.bind(globalThis);
  function decimal(id: string) {
    if (!/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      throw new TypeError('Expected a positive signed 64-bit decimal ID');
    }
    return id;
  }
  function resourcePath(target: IamResource, suffix: string): string {
    if (!['organizations', 'workspaces', 'projects'].includes(target.scope)) throw new TypeError('Unknown IAM scope');
    return `/v1/account/${target.scope}/${decimal(target.id)}/${suffix}`;
  }
  async function send<T>(path: string, method: 'GET' | 'PUT' | 'POST', payload?: object, signal?: AbortSignal): Promise<T> {
    const headers = new Headers({ authorization: `Bearer ${await options.accessToken()}` });
    if (payload !== undefined) headers.set('content-type', 'application/json');
    const response = await transport(new URL(path, base), {
      method, headers, signal, redirect: 'error', body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new IamError(response.status, response.headers.get('x-request-id'));
    }
    return await response.json() as T;
  }
  const path = (effect: IamEffect) => effect === 'deny' ? 'iam-deny-policy' : 'iam-policy';
  const groups = (organization: string) => `/v1/account/organizations/${decimal(organization)}/iam-groups`;
  return {
    listCustomRoles: (target: IamResource, signal?: AbortSignal) =>
      send<CustomIamRole[]>(resourcePath(target, 'iam-roles'), 'GET', undefined, signal),
    createCustomRole: (target: IamResource, definition: Pick<CustomIamRole, 'title' | 'permissions'>, signal?: AbortSignal) =>
      send<CustomIamRole>(resourcePath(target, 'iam-roles'), 'POST', definition, signal),
    updateCustomRole: (target: IamResource, role: CustomIamRole, signal?: AbortSignal) =>
      send<CustomIamRole>(resourcePath(target, 'iam-roles/custom.' + decimal(role.id.replace(/^custom\./, ''))),
        'PUT', { title: role.title, permissions: role.permissions, disabled: role.disabled, revision: role.revision }, signal),
    getProjectTags: (project: string, signal?: AbortSignal) =>
      send<ProjectIamTags>(resourcePath({ scope: 'projects', id: project }, 'iam-tags'), 'GET', undefined, signal),
    setProjectTags: (project: string, replacement: ProjectIamTags, signal?: AbortSignal) =>
      send<ProjectIamTags>(resourcePath({ scope: 'projects', id: project }, 'iam-tags'), 'PUT', replacement, signal),
    listGroups: (organization: string, page?: string | PageOptions, signal?: AbortSignal) =>
      send<IamGroups>(groups(organization) + pageQuery(page, decimal), 'GET', undefined, signal),
    createGroup: (organization: string, name: string, signal?: AbortSignal) =>
      send<IamGroup>(groups(organization), 'POST', { name }, signal),
    setGroupMembers: (organization: string, group: string, replacement: Pick<IamGroup, 'etag' | 'members'>, signal?: AbortSignal) =>
      send<IamGroup>(groups(organization) + '/' + decimal(group), 'PUT', replacement, signal),
    listPolicyProjects: (page?: string | PageOptions, signal?: AbortSignal) =>
      send<IamProjects>('/v1/account/iam-projects' + pageQuery(page, decimal), 'GET', undefined, signal),
    getInheritedIamPolicies: (target: IamResource, signal?: AbortSignal) =>
      send<InheritedIamPolicy[]>(resourcePath(target, 'iam-inherited-policies'), 'GET', undefined, signal),
    queryGrantableRoles: (target: IamResource, signal?: AbortSignal) =>
      send<IamOptions>(resourcePath(target, 'iam-options'), 'GET', undefined, signal),
    getIamPolicy: (target: IamResource, effect: IamEffect = 'allow', signal?: AbortSignal) =>
      send<IamPolicy>(resourcePath(target, path(effect)), 'GET', undefined, signal),
    setIamPolicy: (target: IamResource, replacement: IamPolicy, effect: IamEffect = 'allow', signal?: AbortSignal) =>
      send<IamPolicy>(resourcePath(target, path(effect)), 'PUT', replacement, signal),
    explainIamAccess: (project: string, permissions: string[], signal?: AbortSignal) =>
      send<{ decisions: PermissionDecision[] }>(resourcePath({ scope: 'projects', id: project }, 'explain-iam-access'), 'POST', { permissions }, signal),
    testIamPermissions: (project: string, permissions: string[], signal?: AbortSignal) =>
      send<{ permissions: string[] }>(resourcePath({ scope: 'projects', id: project }, 'test-iam-permissions'), 'POST', { permissions }, signal),
  };
}
