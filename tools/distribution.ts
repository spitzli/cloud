import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { archiveSource, copyDependencyNotices } from './distribution-source.js';
import { preparePluginSources, readPluginLock, sourceDirectory } from './plugin-sources.js';

const root = resolve(import.meta.dir, '..');

function run(cwd: string, command: string, args: string[], capture = true): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
  return result.stdout?.trim() ?? '';
}

function object(input: unknown, keys: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a YAML mapping');
  const fields = input as Record<string, unknown>;
  for (const key of Object.keys(fields)) if (!keys.includes(key)) throw new Error(`Unknown field: ${key}`);
  return fields;
}

function choice<const T extends string>(input: unknown, field: string, options: readonly T[]): T {
  const value = options.find(option => option === input);
  if (!value) throw new Error(`${field} must be one of: ${options.join(', ')}`);
  return value;
}

function enabled(input: unknown, field: string): boolean {
  if (input === undefined) return false;
  if (typeof input !== 'boolean') throw new Error(`${field} must be a boolean`);
  return input;
}

function distribution(input: unknown) {
  const spec = object(input, ['revision', 'hosting', 'cache', 'queue', 'app_domains', 'domain_routes', 'zitadel', 'files']);
  const hosting = choice(spec.hosting ?? 'none', 'hosting', ['none', 'kubernetes-embedded', 'kubernetes-remote', 'docker-remote', 'external']);
  const cache = choice(spec.cache ?? 'memory', 'cache', ['memory', 'dragonfly']);
  const queue = choice(spec.queue ?? 'database', 'queue', ['database', 'rabbitmq']);
  const domains = enabled(spec.app_domains, 'app_domains');
  const zitadel = enabled(spec.zitadel, 'zitadel');
  const files = enabled(spec.files, 'files');
  const externalRoutes = enabled(spec.domain_routes, 'domain_routes');
  if (externalRoutes && hosting !== 'external') throw new Error('domain_routes is for external hosting profiles');
  if (domains && !hosting.startsWith('kubernetes-') && !externalRoutes) {
    throw new Error('app_domains requires a hosting provider with domain_routes');
  }
  if (spec.revision !== undefined && (typeof spec.revision !== 'string' || !/^[a-f0-9]{40}$/.test(spec.revision))) {
    throw new Error('revision must be a full Git commit SHA');
  }
  const revision = run(root, 'git', ['rev-parse', 'HEAD']);
  if (spec.revision !== undefined && revision !== spec.revision) {
    throw new Error(`Check out the requested source revision ${spec.revision} before building`);
  }
  const features = ['postgres'];
  if (domains) features.push('app-domains');
  if (cache === 'dragonfly') features.push('dragonfly');
  if (queue === 'rabbitmq') features.push('rabbitmq');
  if (zitadel) features.push('zitadel');
  if (files) features.push('file-storage');
  if (hosting === 'kubernetes-embedded') features.push('kubernetes');
  const provider = hosting === 'docker-remote' ? 'docker-provider' : hosting === 'kubernetes-remote' ? 'kubernetes-provider' : null;
  const roles = [
    { name: 'api', command: ['server', 'api'], replicas: 1 },
    ...(hosting === 'none' ? [] : [{ name: 'provisioning', command: ['server', 'worker'], replicas: 1 }]),
    ...(domains ? [{ name: 'domain-routes', command: ['server', 'domain-route-worker'], replicas: 1 }] : []),
    { name: 'saas', command: ['server', 'saas-worker'], replicas: 0 },
    { name: 'event-dispatcher', command: ['server', 'plugin-event-dispatcher'], replicas: 0 },
    { name: 'event-relay', command: ['server', 'plugin-event-relay'], replicas: 0 },
    ...(files ? [{ name: 'file-cleanup', command: ['server', 'file-cleanup-worker'], replicas: 1 }] : []),
    ...(provider ? [{ name: 'hosting-provider', command: [provider], replicas: 1 }] : []),
  ];
  const plugin_sources = readPluginLock(root).lock.plugins;
  return { revision, plugin_sources, hosting, cache, queue, app_domains: domains, domain_routes: hosting.startsWith('kubernetes-') || externalRoutes, zitadel, files, features, provider, roles };
}

const save = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');

async function checksum(path: string) {
  const hash = createHash('sha256');
  const reader = Bun.file(path).stream().getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    hash.update(chunk.value);
  }
  return hash.digest('hex');
}

function localTarget() {
  const override = process.env.SPITZLI_DISTRIBUTION_TARGET_DIR;
  return override ? resolve(override) : join(root, 'target', 'distribution-build');
}

async function build(plan: ReturnType<typeof distribution>, output: string, profile: 'release' | 'debug') {
  if (existsSync(output)) throw new Error('Output already exists');
  if (run(root, 'git', ['status', '--porcelain', '--untracked-files=no'])) {
    throw new Error('Commit tracked changes before building a distribution');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'spitzli-distribution-'));
  const checkout = join(scratch, 'source');
  let staging: string | undefined;
  try {
    run(root, 'git', ['worktree', 'add', '--detach', checkout, plan.revision]);
    const plugins = preparePluginSources(checkout);
    staging = mkdtempSync(join(dirname(output), '.spitzli-dist-'));
    const buildKey = createHash('sha256')
      .update(JSON.stringify([plan.revision, plan.features, plan.provider]))
      .digest('hex');
    const target = join(localTarget(), buildKey);
    const cargoArgs = ['--locked', '-p', 'server', '--no-default-features', '--features', plan.features.map(feature => `server/${feature}`).join(',')];
    if (plan.provider) cargoArgs.push('-p', plan.provider);
    run(checkout, 'cargo', ['build', ...cargoArgs, '--target-dir', target, ...(profile === 'release' ? ['--release'] : [])], false);
    const files = ['server', ...(plan.provider ? [plan.provider] : [])];
    for (const file of files) cpSync(join(target, profile, file), join(staging, file), { errorOnExist: true });
    const baseConfig = {
      database: { backend: 'postgres' },
      cache: plan.cache === 'memory' ? { backend: 'memory' } : { backend: 'dragonfly', url: 'rediss://cache.example.net:6379/0', password_file: '/run/secrets/spitzli-cache', integrity_key_file: '/run/secrets/jwks-cache-integrity-key' },
      event_queue: plan.queue === 'database' ? { backend: 'database' } : { backend: 'rabbitmq', queue: 'spitzli-plugin-events', uri_file: '/run/secrets/spitzli-rabbitmq' },
      ...(plan.app_domains ? { app_domains: { dns_resolver: '127.0.0.1:53' } } : {}),
    };
    save(join(staging, 'cloud.yml'), baseConfig);
    run(staging, join(staging, 'server'), ['--config', 'cloud.yml', 'check-config']);
    // The operator mounts this directory when enabling the File API at runtime.
    const deploymentConfig = plan.files ? { ...baseConfig, file_secret_dir: '/run/secrets/spitzli-files' } : baseConfig;
    writeFileSync(join(staging, 'cloud.yml'),
      '# Set source_offer_url to the public HTTPS URL of the matching source archive.\n' +
      Bun.YAML.stringify(deploymentConfig) + '\n');
    save(join(staging, 'processes.json'), plan.roles);
    const launcher = `#!/usr/bin/env bash
set -euo pipefail
cd -- "\$(dirname -- "\$0")"
case "\${1:-}" in
  api) shift; exec ./server --config cloud.yml api "\$@" ;;
  combined) shift; exec ./server --config cloud.yml "\$@" ;;
  provisioning) shift; exec ./server --config cloud.yml worker "\$@" ;;
  ${plan.app_domains ? 'domain-routes) shift; exec ./server --config cloud.yml domain-route-worker "$@" ;;' : ''}
  saas) shift; exec ./server --config cloud.yml saas-worker "$@" ;;
  event-dispatcher) shift; exec ./server --config cloud.yml plugin-event-dispatcher "$@" ;;
  ${plan.files ? 'file-cleanup) shift; exec ./server --config cloud.yml file-cleanup-worker "$@" ;;' : ''}
  event-relay) shift; exec ./server --config cloud.yml plugin-event-relay "\$@" ;;
  ${plan.provider ? `hosting-provider) shift; exec ./${plan.provider} "$@" ;;` : ''}
  *) echo 'Usage: ./start ROLE' >&2; exit 2 ;;
esac
`;
    writeFileSync(join(staging, 'start'), launcher);
    chmodSync(join(staging, 'start'), 0o755);
    for (const file of ['Cargo.lock', 'LICENSE', 'NOTICE', 'LICENSING.md']) cpSync(join(checkout, file), join(staging, file));
    cpSync(join(checkout, 'LICENSES/Apache-2.0.txt'), join(staging, 'LICENSE-Apache-2.0'));
    cpSync(join(checkout, 'crates/maylily/LICENSE'), join(staging, 'LICENSE-Maylily-MIT'));
    if (plan.app_domains) cpSync(join(checkout, sourceDirectory, 'app-domains', 'NOTICE'), join(staging, 'NOTICE-App-Domains'));
    writeFileSync(join(staging, 'dependencies.txt'), run(checkout, 'cargo', ['tree', ...cargoArgs, '-e', 'normal', '--prefix', 'indent']) + '\n');
    const source = `spitzli-cloud-source-${plan.revision}.tar.gz`;
    const sourceRevisions = archiveSource(checkout, plan.revision, scratch, join(staging, source), plugins);
    copyDependencyNotices(checkout, staging, cargoArgs);
    const buildArgs = ['cargo', 'build', ...cargoArgs, ...(profile === 'release' ? ['--release'] : [])];
    save(join(staging, 'distribution.lock.json'), {
      ...plan, build_profile: profile, build_args: buildArgs,
      toolchain: run(checkout, 'rustc', ['-vV']),
      source_archive: source, source_revisions: sourceRevisions,
    });
    writeFileSync(join(staging, 'SOURCE.md'), `# Source for this distribution

Core revision: \`${plan.revision}\`.

The \`${source}\` archive contains the committed source, pinned plugin
sources, licenses and build inputs. The lockfile
in the archive pins dependencies and \`distribution.lock.json\`
records the exact part of the workspace that was built.

Extract the archive and run from its root:

    ${buildArgs.join(' ')}

Publish the matching source archive and SHA256SUMS with this binary
distribution. Configure Core's \`source_offer_url\` to that public archive
and link to the source offer from the service's public entry points.
See LICENSING.md for component terms.
`);
    const entries: string[] = [];
    function collect(directory: string) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) collect(path);
        else entries.push(path.slice(staging!.length + 1));
      }
    }
    collect(staging);
    const sums = await Promise.all(entries.sort().map(async file => `${await checksum(join(staging!, file))}  ${file}`));
    writeFileSync(join(staging, 'SHA256SUMS'), sums.join('\n') + '\n');
    renameSync(staging, output);
    staging = undefined;
    process.stdout.write(output + '\n');
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
    if (existsSync(checkout) && lstatSync(checkout).isDirectory()) run(root, 'git', ['worktree', 'remove', '--force', checkout]);
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  const [command, spec, output, flag, ...rest] = process.argv.slice(2);
  if (!spec || rest.length || (command === 'plan' && output) ||
      (command === 'build' && (!output || (flag !== undefined && flag !== '--debug'))) ||
      (command !== 'plan' && command !== 'build')) {
    throw new Error('Usage: bun tools/distribution.ts plan SPEC.yml | build SPEC.yml OUTPUT [--debug]');
  }
  const plan = distribution(Bun.YAML.parse(await Bun.file(spec).text()));
  if (command === 'plan') process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
  else await build(plan, resolve(output!), flag === '--debug' ? 'debug' : 'release');
} catch (error) {
  process.stderr.write(`Distribution: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
