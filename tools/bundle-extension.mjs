import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const root = process.cwd();
const project = 'examples/m5-project-status';
const proto = 'example/projectstatus/v1/project_status.proto';
const manifest = `${project}/manifest.yml`;
const descriptor = 'target/m5-project-status.bin';
const binary = path => resolve(root, 'node_modules/.bin', path);
const hash = data => createHash('sha256').update(data).digest('hex');
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: 'inherit' });
const work = mkdtempSync(join(tmpdir(), 'spitzli-sdk-extension-'));

try {
  const reference = JSON.parse(execFileSync(resolve('target/debug/server'), ['describe-extension', manifest, descriptor], { encoding: 'utf8' }));
  const output = join(work, 'bundle');
  const pkg = join(output, 'packages/project-status-client');
  const core = join(work, 'core');
  const source = join(work, 'src');
  for (const dir of [pkg, core, source, join(output, 'docs'), join(output, 'contracts', 'example/projectstatus/v1'), join(output, 'contracts', 'spitzli/cloud/v1')]) {
    mkdirSync(dir, { recursive: true });
  }
  run('tar', ['-xzf', resolve('target/spitzli-cloud-contracts.tar.gz'), '-C', core]);
  const base = JSON.parse(readFileSync(join(core, 'packages/client/package.json'), 'utf8'));
  writeFileSync(join(work, 'package.json'), JSON.stringify({ type: 'module', dependencies: {
    '@spitzli/cloud': 'file:./core/packages/client',
    '@bufbuild/protobuf': base.dependencies['@bufbuild/protobuf'],
  } }));
  run('bun', ['install', '--offline', '--ignore-scripts'], work);

  const bufConfig = JSON.stringify({ version: 'v2', modules: [{ path: 'contracts', excludes: ['contracts/example'] }, { path: project }] });
  const template = JSON.stringify({ version: 'v2', plugins: [{ local: binary('protoc-gen-es'), out: join(source, 'gen'), opt: ['target=ts'] }] });
  run(binary('buf'), ['generate', '--config', bufConfig, '--template', template, '--path', `${project}/${proto}`]);
  const generated = join(source, 'gen/example/projectstatus/v1/project_status_pb.ts');
  const generatedSource = readFileSync(generated, 'utf8');
  const importPath = '"../../../spitzli/cloud/v1/cloud_pb"';
  if (!generatedSource.includes(importPath)) throw new Error('Generated import of the Core contract is missing');
  writeFileSync(generated, generatedSource.replaceAll(importPath, '"@spitzli/cloud/proto"'));
  cpSync(`${project}/sdk/index.ts`, join(source, 'index.ts'));
  const binding = { rpc: reference.rpc, socket: reference.websocket, input: reference.mcp.inputSchema, output: reference.mcp.outputSchema };
  writeFileSync(join(source, 'binding.ts'), `import type { ExtensionBinding } from '@spitzli/cloud';\nexport const binding = ${JSON.stringify(binding, null, 2)} as const satisfies ExtensionBinding;\n`);
  run(binary('tsc'), ['--strict', '--module', 'NodeNext', '--target', 'ES2022', '--skipLibCheck', '--declaration', '--rootDir', source, '--outDir', join(pkg, 'dist'), join(source, 'index.ts')], work);
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@spitzli/project-status-client', version: reference.version, type: 'module', license: 'Apache-2.0',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
    peerDependencies: { '@spitzli/cloud': `^${base.version}` },
    dependencies: { '@bufbuild/protobuf': base.dependencies['@bufbuild/protobuf'] },
  }, null, 2) + '\n');
  for (const directory of [output, pkg]) {
    cpSync('LICENSES/Apache-2.0.txt', join(directory, 'LICENSE'));
    cpSync('NOTICE', join(directory, 'NOTICE'));
  }
  cpSync(manifest, join(output, 'manifest.yml'));
  cpSync(descriptor, join(output, 'descriptor.bin'));
  cpSync(`${project}/${proto}`, join(output, 'contracts', proto));
  cpSync(join(core, 'contracts/spitzli/cloud/v1/cloud.proto'), join(output, 'contracts/spitzli/cloud/v1/cloud.proto'));
  writeFileSync(join(output, 'docs/reference.json'), JSON.stringify(reference, null, 2) + '\n');
  cpSync(`${project}/sdk/README.md`, join(pkg, 'README.md'));

  const files = [];
  function collect(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) collect(path);
      else files.push(path);
    }
  }
  collect(output);
  const checksums = files.sort().map(file => `${hash(readFileSync(file))}  ${relative(output, file)}`);
  writeFileSync(join(output, 'SHA256SUMS'), checksums.join('\n') + '\n');
  const archive = resolve(`target/spitzli-project-status-${reference.version}.tar.gz`);
  run('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-C', output, '--use-compress-program=gzip -n', '-cf', archive, '.']);
  process.stdout.write(`${hash(readFileSync(archive))}  ${archive}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
