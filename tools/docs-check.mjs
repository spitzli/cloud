import SwaggerParser from '@apidevtools/swagger-parser';
import { Parser } from '@asyncapi/parser';
import Ajv2020 from 'ajv/dist/2020.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const publicReference = await SwaggerParser.validate('docs/reference/openapi.json');
const operatorReference = await SwaggerParser.validate('apps/operator/openapi.json');
const isOperatorRoute = path => path === '/v1/operator' || path.startsWith('/v1/operator/');
if (Object.keys(publicReference.paths).some(path => isOperatorRoute(path) || path.startsWith('/internal/'))) {
  throw new Error('Public API reference includes a private route');
}
if (Object.keys(operatorReference.paths).some(path => !isOperatorRoute(path))) {
  throw new Error('Operator API reference includes a public route');
}
const { diagnostics, document } = await new Parser().parse(readFileSync('docs/reference/asyncapi.json', 'utf8'));
if (!document || diagnostics.some(item => item.severity === 0)) throw new Error(JSON.stringify(diagnostics, null, 2));

const ajv = new Ajv2020();
const mcp = JSON.parse(readFileSync('docs/reference/mcp.json', 'utf8'));
const examples = JSON.parse(readFileSync('docs/reference/examples.json', 'utf8'));
for (const tool of mcp.tools) {
  const valid = ajv.compile(tool.inputSchema);
  const output = ajv.compile(tool.outputSchema);
  if (!valid(examples[tool.name])) throw new Error(`Invalid generated example for ${tool.name}`);
  if (!output({ error: { code: 'FAILURE_CODE_FORBIDDEN' } })) throw new Error(`Invalid error schema for ${tool.name}`);
}
const manifest = JSON.parse(readFileSync('docs/reference/manifest.json', 'utf8'));
for (const [file, digest] of Object.entries(manifest.artifacts)) {
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) {
    throw new Error(`Invalid reference artifact digest: ${file}`);
  }
}
for (const doc of ['README.md', 'apps/console/README.md', 'apps/operator/README.md', 'docs/reference/README.md']) {
  for (const [, target] of readFileSync(doc, 'utf8').matchAll(/\]\(([^)#]+)\)/g)) {
    if (!target.includes('://')) readFileSync(new URL(target, new URL('../' + doc, import.meta.url)));
  }
}
console.log('OpenAPI, AsyncAPI, MCP schemas, reference links and artifact digests passed');
