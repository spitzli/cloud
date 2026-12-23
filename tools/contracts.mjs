import { fromBinary } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema, FieldDescriptorProto_Type as FieldType } from '@bufbuild/protobuf/wkt';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delegationPaths } from './account-pagination-reference.mjs';
import { filePaths, fileSchemas } from './file-storage-reference.mjs';
import { dirname, join, relative } from 'node:path';

const check = process.argv.includes('--check');
const work = mkdtempSync(join(tmpdir(), 'spitzli-contracts-'));
const bindingsSource = readFileSync('contracts/bindings.json');
const httpSource = readFileSync('contracts/http.json');
const catalog = JSON.parse(bindingsSource);
const httpConfig = JSON.parse(httpSource);
const buf = (args) => execFileSync('node_modules/.bin/buf', args, { stdio: 'inherit' });
const outputs = new Map();
const put = (path, data) => outputs.set(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');

try {
  if (httpConfig.type !== 'google.api.Service' || httpConfig.config_version !== 3) {
    throw new Error('Unsupported HTTP service configuration');
  }
  const httpRoutes = new Map();
  const routePaths = new Set();
  for (const { selector, body, ...patterns } of httpConfig.http.rules) {
    const method = /^spitzli\.cloud\.v1\.(\w+\.\w+)$/.exec(selector)?.[1];
    const entries = Object.entries(patterns);
    const [[verb, pattern] = []] = entries;
    const httpBody = verb === 'post' || verb === 'put';
    if (!method || httpRoutes.has(method) || entries.length !== 1
        || !['get', 'post', 'put', 'delete'].includes(verb) || body !== (httpBody ? '*' : undefined)
        || typeof pattern !== 'string' || !pattern.startsWith('/')) {
      throw new Error(`Invalid HTTP binding ${selector}`);
    }
    const fields = new Set();
    const path = '/' + pattern.slice(1).split('/').map(segment => {
      if (/^[a-z0-9-]+$/.test(segment)) return segment;
      const field = /^\{([a-z][a-z0-9_]*)\.value\}$/.exec(segment)?.[1];
      if (!field || fields.has(field)) throw new Error(`Invalid HTTP path parameter in ${selector}`);
      fields.add(field);
      return `{${field}}`;
    }).join('/');
    const route = `${verb} ${path}`;
    if (!fields.has('project') || routePaths.has(route)) throw new Error(`Invalid HTTP path for ${selector}`);
    routePaths.add(route);
    httpRoutes.set(method, { http: verb.toUpperCase(), path, httpBody });
  }
  const bodyMethods = new Set();
  catalog.methods = catalog.methods.map(({ method, action, ...binding }) => {
    if ('http' in binding || 'path' in binding) throw new Error(`Duplicate HTTP mapping for ${method}`);
    const route = httpRoutes.get(method);
    if (!route) throw new Error(`Missing HTTP binding for ${method}`);
    httpRoutes.delete(method);
    const { http, path, httpBody } = route;
    if (httpBody) bodyMethods.add(method);
    return { method, action, http, path, ...binding };
  });
  if (httpRoutes.size !== 0) throw new Error('HTTP rules must match public unary RPCs');

  buf(['lint']);
  buf(['build', '--path', 'contracts/spitzli/cloud/v1', '--path', 'contracts/spitzli/provider/hosting/v1',
    '--as-file-descriptor-set', '-o', join(work, 'contracts.bin')]);
  const descriptor = readFileSync(join(work, 'contracts.bin'));
  const iamSource = readFileSync('contracts/spitzli/iam/v1/iam.proto');
  const files = fromBinary(FileDescriptorSetSchema, descriptor).file;
  const file = files.find(item => item.package === 'spitzli.cloud.v1');
  if (!file) throw new Error('Public API descriptor missing');
  const cliSource = readFileSync('contracts/cli.json');
  const cli = JSON.parse(cliSource);
  const knownCommands = new Set();
  const cliRows = file.service.flatMap(service => service.method.map(method => {
    const rpc = `${service.name}.${method.name}`;
    const path = cli[rpc];
    if (!Array.isArray(path) || path.length !== 2 || !path.every(p => /^[a-z][a-z-]+$/.test(p))
        || knownCommands.has(path.join(' '))) {
      throw new Error(`Invalid CLI binding for ${rpc}`);
    }
    knownCommands.add(path.join(' '));
    return `| \`spitzli ${path.join(' ')}\` | \`${rpc}\` |`;
  }));
  if (cliRows.length !== Object.keys(cli).length) throw new Error('Unused CLI bindings');
  put('docs/reference/cli.md', [
    '# Spitzli CLI command reference', '', 'Generated from the Cloud Protobuf contract and CLI bindings.', '',
    '| Command | RPC |', '| --- | --- |', ...cliRows,
    '', 'Run any command with `--help` for its flags. Each mutation requires an idempotency key.', '',
  ].join('\n'));
  put('crates/cloud-sdk/schema/spitzli/iam/v1/iam.proto', iamSource.toString());
  put('crates/cloud-sdk/schema/spitzli/cloud/v1/cloud.proto', readFileSync('contracts/spitzli/cloud/v1/cloud.proto', 'utf8'));

  const schemas = {};
  const name = qualified => qualified.split('.').at(-1);
  const message = qualified => file.messageType.find(item => item.name === name(qualified));

  function fieldSchema(field) {
    switch (field.type) {
      case FieldType.MESSAGE: return schema(field.typeName);
      case FieldType.ENUM: {
        const type = file.enumType.find(item => item.name === name(field.typeName));
        if (!type) throw new Error(`Unknown enum ${field.typeName}`);
        return { type: 'string', enum: type.value.map(value => value.name) };
      }
      case FieldType.STRING: return { type: 'string' };
      case FieldType.UINT32: return { type: 'integer', minimum: 0, maximum: 4294967295 };
      case FieldType.BOOL: return { type: 'boolean' };
      default: throw new Error(`Unsupported public field in ${field.name}`);
    }
  }

  function schema(qualified) {
    const type = message(qualified);
    if (!type) throw new Error(`Unknown type ${qualified}`);
    if (schemas[type.name]) return schemas[type.name];
    const fields = Object.fromEntries(type.field.map(field => [
      field.jsonName,
      field.label === 3 ? { type: 'array', items: fieldSchema(field) } : fieldSchema(field),
    ]));
    const required = type.name.endsWith('Id') ? ['value']
      : type.name.endsWith('Request') ? Object.keys(fields).filter(key => !['after', 'pageSize', 'http'].includes(key) && (key !== 'replicas' || type.name !== 'CreateAppRequest'))
      : { AppPage: ['apps'], AppBuild: ['id','project','app','expectedGeneration','commit','state'], AppHttp: ['port','readinessPath'], OperationReceipt: ['app','operation'], App: ['id','project','name','image','replicas','generation','state'], Operation: ['receipt','state'], OperationEvent: ['eventId','cursor','operation'], Failure: ['code'] }[type.name] ?? [];
    if (type.name.endsWith('Id')) fields.value = {
      type: 'string',
      description: 'Positive signed 64-bit decimal ID.',
      pattern: '^[1-9][0-9]{0,18}$',
    };
    if (type.name === 'AppHttp') {
      fields.port = { type: 'integer', minimum: 1, maximum: 65535 };
      fields.readinessPath = { type: 'string', maxLength: 128, pattern: '^/(?:[A-Za-z0-9._~-]+/)*[A-Za-z0-9._~-]*$' };
    }
    if (fields.commit) fields.commit = { type: 'string', pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' };
    if (type.name === 'ListAppsRequest') {
      fields.after = { ...fields.after, pattern: '^[1-9][0-9]{0,18}$' };
      fields.pageSize = { type: 'integer', minimum: 1, maximum: 20, default: 16 };
    }
    if (type.name === 'AppPage') fields.nextCursor = { ...fields.nextCursor, pattern: '^[1-9][0-9]{0,18}$' };
    if (type.name.endsWith('Request')) {
      if (fields.image) fields.image = { type: 'string', maxLength: 327, pattern: '^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$' };
      if (fields.name) fields.name = { type: 'string', maxLength: 63, pattern: '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$' };
      if (fields.replicas) fields.replicas = { type: 'integer', minimum: 1, maximum: 10 };
      if (fields.expectedGeneration) fields.expectedGeneration.minimum = 1;
    }
    const result = { type: 'object', additionalProperties: false, properties: fields, required };
    schemas[type.name] = result;
    return result;
  }

  const methods = new Map(file.service.flatMap(service => service.method.map(method => [`${service.name}.${method.name}`, method])));
  const tools = {};
  const paths = {};
  const channels = {};
  const descriptors = new Map();
  const examples = {};
  const idempotency = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[!-~]+$' };
  const problem = { type: 'object', required: ['type','title','status','failure'], properties: {
    type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, failure: schema('Failure')
  } };
  for (const binding of catalog.methods) {
    const method = methods.get(binding.method);
    if (!method || method.serverStreaming || method.clientStreaming) throw new Error(`Invalid binding ${binding.method}`);
    methods.delete(binding.method);
    const input = schema(method.inputType);
    const output = schema(method.outputType);
    const mcpInput = binding.key
      ? { ...input, properties: { ...input.properties, idempotencyKey: idempotency }, required: [...input.required, 'idempotencyKey'] }
      : input;
    const failure = { type: 'object', additionalProperties: false, required: ['error'], properties: { error: schema('Failure') } };
    const tool = { name: binding.tool, description: binding.description, inputSchema: mcpInput,
      outputSchema: { type: 'object', oneOf: [output, failure] } };
    examples[binding.tool] = { ...binding.example, ...(binding.key ? { idempotencyKey: 'demo-job-001' } : {}) };
    tools[binding.tool] = tool;
    const { example: _example, ...registration } = binding;
    descriptors.set(method.name, { ...registration, input: name(method.inputType), output: name(method.outputType) });
    const pathFields = [...binding.path.matchAll(/\{(\w+)\}/g)].map(match => match[1]);
    const parameters = pathFields.map(field => {
      if (!input.properties[field]?.properties?.value) throw new Error(`Unknown ID mapping ${binding.method} ${field}`);
      return { name: field, in: 'path', required: true, schema: input.properties[field].properties.value };
    });
    if (binding.key) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: idempotency });
    const conditional = 'expectedGeneration' in input.properties;
    if (conditional) parameters.push({ name: 'If-Match', in: 'header', required: true, schema: { type: 'string', pattern: '^"[0-9]+"$' } });
    for (const field of ['after', 'pageSize']) {
      if (field in input.properties) parameters.push({ name: field, in: 'query', schema: input.properties[field] });
    }
    const success = binding.key ? '202' : '200';
    const route = {
      operationId: binding.method, summary: binding.description, 'x-permission': binding.action, parameters,
      responses: {
        [success]: { description: binding.key ? 'Accepted operation' : 'Current state', content: { 'application/json': { schema: output } } },
        default: { description: 'Typed problem details', content: { 'application/problem+json': { schema: problem } } },
      }
    };
    if (binding.key) route.responses[success].headers = { Location: { schema: { type: 'string' } } };
    if (bodyMethods.has(binding.method)) {
      const body = Object.fromEntries(Object.entries(input.properties).filter(([field]) => !pathFields.includes(field) && field !== 'expectedGeneration'));
      route.requestBody = { required: true, content: { 'application/json': { schema: {
        ...input, properties: body, required: input.required.filter(key => key in body),
      } } } };
    }
    (paths[binding.path] ??= {})[binding.http.toLowerCase()] = route;
    channels[method.name] = {
      command: { payload: { type: 'object', required: ['id','operation','input',...(binding.key ? ['idempotencyKey'] : [])], properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 }, operation: { const: binding.socket },
        input, ...(binding.key ? { idempotencyKey: idempotency } : {})
      }}},
      result: { payload: { type: 'object', required: ['type','id','result'], properties: {
        type: { const: 'result' }, id: { type: 'string' }, result: output
      }}}
    };
  }
  const watch = methods.get(catalog.watch.method);
  if (methods.size !== 1 || !watch?.serverStreaming) throw new Error('Public RPC descriptor drift');
  channels.WatchEvents = {
    subscribe: { payload: { type: 'object', required: ['id','operation','input'], properties: {
      id: { type: 'string' }, operation: { const: catalog.watch.socket }, input: schema(watch.inputType)
    }}},
    event: { payload: { type: 'object', required: ['type','id','event'], properties: {
      type: { const: 'event' }, id: { type: 'string' }, event: schema(watch.outputType),
    }}},
    complete: { payload: { type: 'object', required: ['type','id'], properties: { type: { const: 'complete' }, id: { type: 'string' } } }},
  };
  channels.Common = {
    error: { payload: { type: 'object', required: ['type','error'], properties: { type: { const: 'error' }, id: { type: 'string' }, error: schema('Failure') } }},
    cancel: { payload: { type: 'object', required: ['id','operation','input'], properties: { id: { type: 'string' }, operation: { const: 'operations.v1.cancel' }, input: { type: 'object' } } }},
  };

  const info = { title: 'Spitzli Cloud', version: catalog.version };
  put('docs/reference/openapi.json', { openapi: '3.1.1', info, paths: { ...paths, ...filePaths, ...delegationPaths }, security: [{ bearer: [] }], components: { schemas: fileSchemas, securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } } });
  const messages = Object.fromEntries(Object.entries(channels).flatMap(([method, group]) => Object.entries(group).map(([key,value]) => [`${method}_${key}`, value])));
  put('docs/reference/asyncapi.json', { asyncapi: '3.0.0', info,
    channels: { socket: { address: '/v1/socket', messages, 'x-subprotocol': catalog.websocketProtocol } },
    operations: Object.fromEntries(Object.keys(messages).map(key => [key, {
      action: /_(command|subscribe|cancel)$/.test(key) ? 'receive' : 'send',
      channel: { $ref: '#/channels/socket' }, messages: [{ $ref: `#/channels/socket/messages/${key}` }]
    }]))
  });
  put('docs/reference/examples.json', examples);
  put('docs/reference/mcp.json', { protocolVersion: catalog.mcpVersion, tools: Object.values(tools) });
  put('docs/reference/README.md', [
    '# Spitzli Cloud API', '', `Version ${catalog.version}. MCP ${catalog.mcpVersion}. WebSocket subprotocol \`${catalog.websocketProtocol}\`.`, '',
    '[OpenAPI](openapi.json) · [AsyncAPI](asyncapi.json) · [MCP tools](mcp.json) · [Synthetic requests](examples.json)', '',
    '| Binary gRPC method | HTTP | WebSocket | MCP | Permission |', '|---|---|---|---|---|',
    ...catalog.methods.map(binding => {
      const [service, method] = binding.method.split('.');
      return `| /spitzli.cloud.v1.${service}/${method} | ${binding.http} ${binding.path} | ${binding.socket} | ${binding.tool} | ${binding.action} |`;
    }),
    '', 'Use `Operations.WatchEvents` for gRPC streaming and `operations.v1.watch` for WebSocket streaming. Both use the same cursor as the replay endpoints.', '',
    ...catalog.methods.flatMap(binding => [`### ${binding.method}`, '', binding.description, '']),
  ].join('\n'));
  put('packages/client/src/gen/catalog.ts',
    '// Generated by tools/contracts.mjs.\n' +
    `export const methods = ${JSON.stringify(Object.fromEntries(descriptors), null, 2)} as const;\n` +
    `export const schemas = ${JSON.stringify(schemas, null, 2)} as const;\n` +
    `export const websocketProtocol = ${JSON.stringify(catalog.websocketProtocol)};\n` +
    `export const watchOperation = ${JSON.stringify(catalog.watch.socket)};\n`
  );

  const generated = join(work, 'typescript');
  const opts = JSON.stringify({ version: 'v2', plugins: [{ local: 'node_modules/.bin/protoc-gen-es', out: generated, opt: ['target=ts'] }] });
  // Only public types are shipped in the browser package.
  buf(['generate', '--template', opts, '--path', 'contracts/spitzli/cloud/v1/cloud.proto', '--path', 'contracts/spitzli/iam/v1/iam.proto']);
  function collect(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) collect(path);
      else put(join('packages/client/src/gen', relative(generated, path)), readFileSync(path, 'utf8').replace(/^\/\* eslint-disable \*\/\n/m, '').trimEnd() + '\n');
    }
  }
  collect(generated);
  const digests = Object.fromEntries([...outputs].map(([path,data]) => [path, createHash('sha256').update(data).digest('hex')]));
  const sourceDigest = createHash('sha256').update(descriptor).update(iamSource).update(bindingsSource).update(httpSource).update(cliSource).update(JSON.stringify({ filePaths, fileSchemas, delegationPaths })).digest('hex');
  put('docs/reference/manifest.json', { ...info, mcpVersion: catalog.mcpVersion, digestAlgorithm: 'SHA-256', sourceDigest, artifacts: digests });
  put('apps/cli/contracts/cli.json', cliSource.toString());
  put('apps/cli/contracts/bindings.json', bindingsSource.toString());
  put('apps/cli/assets/favicon.svg', readFileSync('apps/login/brand/public/spitzli/favicon.svg', 'utf8'));
  for (const [path,data] of outputs) {
    if (check) {
      if (readFileSync(path, 'utf8') !== data) throw new Error(`Stale output ${path}`);
    } else {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
