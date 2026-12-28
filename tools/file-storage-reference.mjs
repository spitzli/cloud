import { pageSize } from './account-pagination-reference.mjs';

const decimal = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' };
const fileId = { type: 'string', pattern: '^[0-9a-f]{32}$' };
const digest = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const binary = { type: 'string', format: 'binary' };
const file = { $ref: '#/components/schemas/StoredFile' };
const parameter = (name, location, schema, description, required = true) => ({
  name, in: location, required, schema, description,
});
const workspace = parameter('workspace', 'path', decimal, 'Workspace ID.');
const area = parameter('area', 'path', decimal, 'Registered file area ID.');
const object = parameter('file', 'path', fileId, 'Opaque file ID.');
const json = (description, schema) => ({ description, content: { 'application/json': { schema } } });
const errors = {
  400: { description: 'Invalid input.' },
  401: { description: 'An account login is required.' },
  403: { description: 'This account cannot access workspace resources.' },
  404: { description: 'The file, area, workspace or offering is unavailable to this account.' },
  409: { description: 'Quota exhausted, replay conflict, concurrent transfer or provider write failure.' },
  412: { description: 'The upload receipt or lease can no longer be used.' },
  503: { description: 'A required backend or storage placement is unavailable.' },
};
const describe = (operationId, summary, parameters, responses) => ({
  operationId, summary, tags: ['Storage'], parameters, responses: { ...responses, ...errors },
});
const areas = '/v1/account/workspaces/{workspace}/file-areas';
const collection = `${areas}/{area}/files`;
const areaSchema = { $ref: '#/components/schemas/FileArea' };
export const filePaths = {
  [areas]: {
    get: describe('listFileAreas', 'List registered workspace file areas', [
      workspace, parameter('after', 'query', decimal, 'Pagination cursor returned by the previous page.', false), pageSize,
    ], { 200: json('Registered file areas.', { $ref: '#/components/schemas/FileAreaPage' }) }),
  },
  [`${areas}/{area}`]: {
    get: describe('getFileArea', 'Get a registered workspace file area', [workspace, area], {
      200: json('File area metadata.', areaSchema),
    }),
  },
  [collection]: {
    get: describe('listFiles', 'List files in a workspace file area', [
      workspace, area, parameter('after', 'query', fileId, 'Pagination cursor returned by the previous page.', false), pageSize,
    ], { 200: json('Committed files.', { $ref: '#/components/schemas/StoredFilePage' }) }),
    post: {
      ...describe('uploadFile', 'Upload and commit a file', [
        workspace, area,
        parameter('Idempotency-Key', 'header', { type: 'string', minLength: 1, maxLength: 128 }, 'Reuse for a retry of the same file.'),
        parameter('X-Spitzli-File-Name', 'header', { type: 'string', minLength: 1, maxLength: 768 }, 'Percent-encoded UTF-8 display name.'),
        parameter('X-Spitzli-File-Size', 'header', decimal, 'Content length in bytes, from 1 to 67108864.'),
        parameter('X-Spitzli-Content-Sha256', 'header', digest, 'SHA-256 of the entire request body.'),
      ], { 200: json('Previously committed file for this key.', file), 201: json('File committed.', file) }),
      requestBody: { required: true, content: { 'application/octet-stream': { schema: binary } } },
    },
  },
  [`${collection}/{file}`]: {
    get: describe('getFile', 'Get file metadata', [workspace, area, object], { 200: json('File metadata.', file) }),
    delete: describe('deleteFile', 'Request file deletion', [workspace, area, object], {
      202: { description: 'Accepted for cleanup. The file is no longer visible.' },
    }),
  },
  [`${collection}/{file}/content`]: {
    get: describe('downloadFile', 'Download file contents', [workspace, area, object], {
      200: { description: 'File contents served as an attachment.', content: { 'application/octet-stream': { schema: binary } } },
    }),
  },
};

export const fileSchemas = {
  FileArea: {
    type: 'object',
    required: ['id', 'name', 'backend', 'quotaBytes', 'status'],
    properties: {
      id: decimal, name: { type: 'string' }, backend: { enum: ['sftp', 's3'] },
      quotaBytes: decimal, purpose: { type: 'string' }, status: { const: 'registered' },
    },
  },
  FileAreaPage: {
    type: 'object',
    required: ['items'],
    properties: { items: { type: 'array', items: areaSchema }, nextCursor: decimal },
  },
  StoredFile: {
    type: 'object',
    required: ['id', 'name', 'sizeBytes', 'sha256'],
    properties: { id: fileId, name: { type: 'string' }, sizeBytes: decimal, sha256: digest },
  },
  StoredFilePage: {
    type: 'object',
    required: ['items'],
    properties: { items: { type: 'array', items: file }, nextCursor: fileId },
  },
};
