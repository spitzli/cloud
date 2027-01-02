import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

export const sourceDirectory = '.plugin-sources';
const marker = '.spitzli-lock';

type Pin = {
  repository: string;
  commit: string;
  crate?: string;
  library?: { module: string; type: string; modules: string[] };
};

type Lock = { version: 1; plugins: Record<string, Pin> };

export function readPluginLock(root: string) {
  const contents = readFileSync(join(root, 'plugins.lock.json'), 'utf8');
  const lock = JSON.parse(contents) as Lock;
  if (lock.version !== 1 || !lock.plugins || typeof lock.plugins !== 'object' || Array.isArray(lock.plugins)) {
    throw new Error('Unsupported plugin source lock');
  }
  for (const [name, pin] of Object.entries(lock.plugins)) {
    const repo = new URL(pin.repository);
    if (!/^[a-z][a-z0-9-]*$/.test(name) ||
        repo.protocol !== 'https:' || !repo.hostname || repo.username || repo.password || repo.search || repo.hash ||
        !/^[a-f0-9]{40}$/.test(pin.commit) ||
        (pin.crate !== undefined && !/^[a-z][a-z0-9_-]*$/.test(pin.crate))) {
      throw new Error(`Invalid plugin source pin for ${name}`);
    }
    if (pin.library &&
        (!Array.isArray(pin.library.modules) ||
         ![pin.library.module, ...pin.library.modules].every(name => /^[a-z][a-z0-9_]*$/.test(name)) ||
         !/^[A-Z][A-Za-z0-9]*$/.test(pin.library.type))) {
      throw new Error(`Invalid library entry for ${name}`);
    }
  }
  return { lock, digest: createHash('sha256').update(contents).digest('hex') };
}

function run(cwd: string, command: string, args: string[], allowedFailure = false) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', allowedFailure ? 'ignore' : 'inherit'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (allowedFailure) return undefined;
    throw new Error(`${command} ${args[0]} failed`);
  }
  return result.stdout;
}

function readPluginSource(name: string, pin: Pin, stage: string, output: string) {
  const repository = join(stage, name);
  mkdirSync(repository);
  run(repository, 'git', ['init', '--quiet']);
  run(repository, 'git', ['-c', 'credential.helper=', 'fetch', '--quiet', '--no-tags', '--depth=1', pin.repository, pin.commit]);
  if (run(repository, 'git', ['rev-parse', 'FETCH_HEAD'])?.trim() !== pin.commit) {
    throw new Error(`Fetched an unexpected revision for ${name}`);
  }
  const tar = join(stage, `${name}.tar`);
  run(repository, 'git', ['archive', '--format=tar', `--output=${tar}`, pin.crate ? `${pin.commit}:${pin.crate}` : pin.commit]);
  mkdirSync(output);
  // GNU tar in Git Bash treats a Windows drive prefix as a remote host.
  const archive = relative(output, tar).split(sep).join('/');
  run(output, 'tar', ['-xf', archive, '--no-same-owner']);
  if (!existsSync(join(output, 'Cargo.toml'))) throw new Error(`Source pin does not contain a Rust crate for ${name}`);
  if (pin.crate) {
    for (const file of ['LICENSE', 'NOTICE', 'COMMERCIAL-LICENSING.md']) {
      if (existsSync(join(output, file))) continue;
      const text = run(repository, 'git', ['show', `${pin.commit}:${file}`], true);
      if (text !== undefined) writeFileSync(join(output, file), text, { flag: 'wx' });
    }
  }
  if (pin.library) {
    const { module, type, modules } = pin.library;
    const declarations = [module, ...modules].map(name => `mod ${name};`).join('\n');
    writeFileSync(join(output, 'src/lib.rs'), `// Generated library entry for the pinned provider source.\n${declarations}\n\npub use ${module}::${type};\n`, { flag: 'wx' });
  }
}

export function preparePluginSources(root: string) {
  const { lock, digest } = readPluginLock(root);
  const output = join(root, sourceDirectory);
  const entries = Object.entries(lock.plugins);
  const revisions = entries.map(([name, pin]) => ({
    path: `${sourceDirectory}/${name}`,
    repository: pin.repository,
    commit: pin.commit,
  }));
  const readyMarker = join(output, marker);
  const isReady = () => existsSync(readyMarker) &&
    readFileSync(readyMarker, 'utf8').trim() === digest &&
    entries.every(([name]) => existsSync(join(output, name, 'Cargo.toml')));
  if (existsSync(output) && !existsSync(readyMarker)) {
    throw new Error(`Unmanaged plugin sources directory: ${output}`);
  }
  if (isReady()) return revisions;
  const stage = mkdtempSync(join(root, '.plugin-fetch-'));
  const ready = join(stage, 'ready');
  const backup = join(stage, 'previous');
  try {
    mkdirSync(ready);
    for (const [name, pin] of entries) readPluginSource(name, pin, stage, join(ready, name));
    writeFileSync(join(ready, marker), digest + '\n');
    if (isReady()) return revisions;
    if (existsSync(output)) renameSync(output, backup);
    try {
      renameSync(ready, output);
    } catch (error) {
      if (existsSync(backup) && !existsSync(output)) renameSync(backup, output);
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return revisions;
}

if (import.meta.main) {
  const [directory, ...rest] = process.argv.slice(2);
  if (rest.length) throw new Error('Usage: bun tools/plugin-sources.ts [CORE_CHECKOUT]');
  const revisions = preparePluginSources(resolve(directory ?? join(import.meta.dir, '..')));
  process.stdout.write(`Plugin sources ready (${revisions.length} pinned repositories)\n`);
}
