import { pageQuery, type PageOptions } from './pagination.js';

/** Account-authenticated file transfers over HTTP. File contents stay streamable. */
export type StoredFile = { id: string; name: string; sizeBytes: string; sha256: string };
export type FilePage = { items: StoredFile[]; nextCursor?: string };
export type FileArea = { workspace: string; area: string };
export type FileAreaInfo = {
  id: string; name: string; backend: 's3' | 'sftp'; quotaBytes: string; purpose?: string; status: 'registered';
};
export type FileAreaPage = { items: FileAreaInfo[]; nextCursor?: string };

export class StorageError extends Error {
  constructor(public readonly status: number, public readonly requestId: string | null) {
    super(`Storage request failed with HTTP ${status}`);
  }
}

export function storageClient(baseUrl: string, options: {
  accessToken: () => string | Promise<string>;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}) {
  const base = new URL(baseUrl);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  if (base.username || base.password || base.search || base.hash || base.pathname !== '/' ||
      (base.protocol !== 'https:' && !(base.protocol === 'http:' && local))) {
    throw new TypeError('Expected an HTTPS origin or loopback HTTP origin');
  }
  const areas = (workspace: string) => `/v1/account/workspaces/${decimal(workspace)}/file-areas`;
  const areaPath = (area: FileArea) => `${areas(area.workspace)}/${decimal(area.area)}`;
  const header = (area: FileArea) => `${areaPath(area)}/files`;
  const object = (area: FileArea, file: string) => `${header(area)}/${fileId(file)}`;
  const transport = options.fetch ?? globalThis.fetch.bind(globalThis);
  async function send(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${await options.accessToken()}`);
    const response = await transport(new URL(path, base), { ...init, headers, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new StorageError(response.status, response.headers.get('x-request-id'));
    }
    return response;
  }
  return {
    async listAreas(workspace: string, page?: string | PageOptions, signal?: AbortSignal): Promise<FileAreaPage> {
      const cursor = pageQuery(page, decimal);
      return (await send(areas(workspace) + cursor, { signal })).json() as Promise<FileAreaPage>;
    },
    async getArea(area: FileArea, signal?: AbortSignal): Promise<FileAreaInfo> {
      return (await send(areaPath(area), { signal })).json() as Promise<FileAreaInfo>;
    },
    async list(area: FileArea, page?: string | PageOptions, signal?: AbortSignal): Promise<FilePage> {
      const cursor = pageQuery(page, fileId);
      return (await send(header(area) + cursor, { signal })).json() as Promise<FilePage>;
    },
    async get(area: FileArea, file: string, signal?: AbortSignal): Promise<StoredFile> {
      return (await send(object(area, file), { signal })).json() as Promise<StoredFile>;
    },
    async upload(area: FileArea, file: Blob, input: { name: string; sha256: string; idempotencyKey: string; signal?: AbortSignal }): Promise<StoredFile> {
      const response = await send(header(area), {
        method: 'POST', signal: input.signal, body: file,
        headers: {
          'content-type': 'application/octet-stream',
          'idempotency-key': input.idempotencyKey,
          'x-spitzli-file-name': encodeURIComponent(input.name),
          'x-spitzli-file-size': String(file.size),
          'x-spitzli-content-sha256': input.sha256,
        },
      });
      return response.json() as Promise<StoredFile>;
    },
    download(area: FileArea, file: string, signal?: AbortSignal) {
      return send(`${object(area, file)}/content`, { signal });
    },
    async delete(area: FileArea, file: string, signal?: AbortSignal) {
      await send(object(area, file), { method: 'DELETE', signal });
    },
  };
}

function decimal(id: string) {
  if (!/^[1-9][0-9]{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
    throw new TypeError('Expected a positive signed 64-bit decimal ID');
  }
  return id;
}

function fileId(id: string) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new TypeError('Expected a file ID');
  return id;
}
