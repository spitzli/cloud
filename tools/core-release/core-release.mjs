// Coordinated Core release: one version for the CLI, Rust SDKs and npm SDKs.
// Only `plan` loads dependencies. Every command that can see a credential runs
// on Node built-ins. Commands use the release checkout as working directory.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const FIRST_VERSION = '0.2.0';
// First commit of the current Core. Older history belongs to the previous product.
export const FIRST_BASELINE = 'e78a2f57';
const repository = 'spitzli/cloud';
const repositoryUrl = `https://github.com/${repository}.git`;
const environment = 'core-release';
const kit = 'apps/cli/assets/plugin-kit.tar.gz';
const coreCrates = ['spitzli-cloud-sdk', 'spitzli-cli']; // dependency order

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
const git = (args, options = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options }).trim();
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: 'inherit', ...options });
const digest = (algorithm, encoding, file) => createHash(algorithm).update(readFileSync(file)).digest(encoding);
const integrity = file => 'sha512-' + digest('sha512', 'base64', file);
const checksum = file => digest('sha256', 'hex', file);
function need(name) {
  if (!process.env[name]) throw Error(`Missing ${name}`);
  return process.env[name];
}
function output(values) {
  for (const [key, value] of Object.entries(values)) {
    console.log(`${key}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

// ---- version planning -----------------------------------------------------

export const parseVersion = value => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value ?? '');
  if (!match) throw Error(`Expected a stable version, got ${value}`);
  return match.slice(1).map(Number);
};
export const compareVersions = (a, b) => {
  const [left, right] = [parseVersion(a), parseVersion(b)];
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
};
// Ignores the old v0.1.0-alpha.* tags as well as any package-specific tags.
export const stableVersions = tags => tags
  .filter(tag => /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag))
  .map(tag => tag.slice(1)).sort(compareVersions);

// Decide which commit is released. A tagged version is always resumed at its tag.
export function selectRelease({ head, resume, tags, headTags }) {
  const latest = stableVersions(tags).at(-1) ?? null;
  const wanted = resume ? resume.replace(/^v/, '') : stableVersions(headTags).at(-1);
  if (!wanted) return { version: null, ref: head, previous: latest };
  parseVersion(wanted);
  if (!tags.includes('v' + wanted)) throw Error(`Cannot resume v${wanted}: the tag does not exist`);
  // Publishing an old version now would move npm's latest tag and Buf's main label back.
  if (wanted !== latest) throw Error(`Cannot resume v${wanted}: v${latest} is newer`);
  return { version: wanted, ref: 'v' + wanted, previous: stableVersions(tags).at(-2) ?? null };
}

// Dry-run semantic-release against a disposable mirror. It normally proves push
// access first, and this keeps the planner free of any repository credential.
export async function planVersion({ source, ref, previous, omit, baseline = FIRST_BASELINE }) {
  const { default: semanticRelease } = await import('semantic-release');
  const temp = mkdtempSync(join(tmpdir(), 'core-release-plan-'));
  try {
    const mirror = join(temp, 'mirror.git'), work = join(temp, 'work');
    const sha = git(['rev-parse', `${ref}^{commit}`], { cwd: source });
    git(['clone', '--quiet', '--bare', '--no-local', source, mirror]);
    git(['update-ref', 'refs/heads/main', sha], { cwd: mirror });
    git(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: mirror });
    if (omit) git(['tag', '--delete', 'v' + omit], { cwd: mirror });
    // Reserve the old npm CLI line as a synthetic baseline in the disposable mirror only.
    if (!previous) git(['tag', 'v0.1.0', baseline], { cwd: mirror });
    git(['clone', '--quiet', mirror, work]);

    const preset = 'conventionalcommits';
    const analyzer = previous && !previous.startsWith('0.') ? { preset } : { preset, releaseRules: [{ breaking: true, release: 'minor' }] };
    const notes = previous ? { preset } : { preset, linkCompare: false };
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${mirror}.insteadOf`, GIT_CONFIG_VALUE_0: repositoryUrl,
    };
    const result = await semanticRelease({
      branches: ['main'], repositoryUrl, tagFormat: 'v${version}', dryRun: true, ci: false,
      plugins: [['@semantic-release/commit-analyzer', analyzer], ['@semantic-release/release-notes-generator', notes]],
    }, { cwd: work, env, stdout: process.stderr, stderr: process.stderr });
    if (!result) return null;
    const { version, notes: changelog } = result.nextRelease;
    if (!previous && version !== FIRST_VERSION) throw Error(`The first release must be ${FIRST_VERSION}, semantic-release planned ${version}`);
    if (omit && version !== omit) throw Error(`v${omit} does not match its commits, which plan ${version}`);
    return { version, sha, notes: changelog.trim() + '\n' };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// ---- GitHub ---------------------------------------------------------------

async function github(path, { method = 'GET', body, allow = [] } = {}) {
  const response = await fetch(`https://api.github.com/repos/${repository}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${need('GITHUB_TOKEN')}`, 'x-github-api-version': '2022-11-28' },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (allow.includes(response.status)) return null;
  if (!response.ok) throw Error(`GitHub ${method} ${path} returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response.json();
}

function assertDispatch() {
  const expected = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repository, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' };
  for (const [name, value] of Object.entries(expected)) {
    if (process.env[name] !== value) throw Error(`Publishing requires ${name}=${value}`);
  }
}

// Returns every unmet precondition, so an operator can fix them in one pass.
export function gateProblems({ enabled, protectedRef, environment: env, branches, checks, previous, previousRelease }) {
  const problems = [];
  if (enabled !== 'true') problems.push('Repository variable SPITZLI_CORE_RELEASE is not "true"');
  if (protectedRef !== 'true') problems.push('main has no branch protection or ruleset');
  // GitHub silently creates a missing environment without any protection.
  if (!env) problems.push(`Environment ${environment} does not exist`);
  else {
    if (!env.protection_rules?.some(rule => rule.type === 'required_reviewers' && rule.reviewers?.length))
      problems.push(`Environment ${environment} has no required reviewers`);
    if (!env.deployment_branch_policy?.custom_branch_policies || branches?.length !== 1 ||
        branches[0].name !== 'main' || (branches[0].type ?? 'branch') !== 'branch')
      problems.push(`Environment ${environment} must allow deployments from the branch main only`);
  }
  if (!checks) problems.push('Greenfield checks have no successful main run for the release commit');
  if (previous && !previousRelease) problems.push(`v${previous} is incomplete. Resume it before planning another version`);
  return problems;
}

async function gate(plan) {
  assertDispatch();
  const env = await github(`/environments/${environment}`, { allow: [404] });
  const policy = env?.deployment_branch_policy?.custom_branch_policies
    ? await github(`/environments/${environment}/deployment-branch-policies`) : null;
  const runs = await github(`/actions/workflows/greenfield-check.yml/runs?branch=main&event=push&status=success&head_sha=${plan.sha}`);
  const release = plan.previous && await github(`/releases/tags/v${plan.previous}`, { allow: [404] });
  const problems = gateProblems({
    enabled: process.env.RELEASE_ENABLED, protectedRef: process.env.REF_PROTECTED, environment: env,
    branches: policy?.branch_policies, checks: runs.total_count > 0,
    previous: plan.previous, previousRelease: release && !release.draft,
  });
  if (problems.length) throw Error('Release gate closed:\n- ' + problems.join('\n- '));
}

async function plan(out) {
  const tags = git(['tag', '--merged', 'HEAD']).split('\n').filter(Boolean);
  const headTags = git(['tag', '--points-at', 'HEAD']).split('\n').filter(Boolean);
  const selected = selectRelease({ head: 'HEAD', resume: process.env.RESUME_VERSION?.trim(), tags, headTags });
  const next = await planVersion({ source: process.cwd(), ref: selected.ref, previous: selected.previous, omit: selected.version });
  if (!next) throw Error('No releasable Conventional Commits since the last version');
  const result = { version: next.version, sha: next.sha, previous: selected.previous ?? '', resumed: Boolean(selected.version) };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'notes.md'), next.notes);
  output(result);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `# ${selected.version ? 'Resume' : 'Plan'} v${next.version}\n\nCommit \`${next.sha}\`\n\n${next.notes}`);
  if (process.env.PUBLISH === 'true') {
    if (process.env.ARCHIVES_ONLY === 'true') {
      assertDispatch();
      if (result.sha !== need('GITHUB_SHA')) throw Error('Publish GitHub archives from the selected main commit only');
      const runs = await github(`/actions/workflows/greenfield-check.yml/runs?branch=main&event=push&status=success&head_sha=${result.sha}`);
      if (!runs.total_count) throw Error('Greenfield checks have not passed on this main commit');
    } else await gate(result);
  }
}

// ---- unprivileged build ---------------------------------------------------

function replaceOnce(file, pattern, replacement) {
  const text = readFileSync(file, 'utf8');
  if ([...text.matchAll(pattern)].length !== 1) throw Error(`Unexpected version fields in ${file}`);
  writeFileSync(file, text.replace(pattern, replacement));
}

// Versions live in tags. The stamped files are published but never pushed to main.
export function stampManifests(version, cargoManifests) {
  parseVersion(version);
  replaceOnce('Cargo.toml', /(\[workspace\.package\]\nversion = ")[^"]+/g, `$1${version}`);
  replaceOnce('crates/cloud-sdk/Cargo.toml', /(\[package\]\nname = "spitzli-cloud-sdk"\nversion = ")[^"]+/g, `$1${version}`);
  // Local crates require each other by path and version. Keep every such pair in step.
  for (const file of cargoManifests) {
    const text = readFileSync(file, 'utf8');
    const next = text.replace(/^[\w-]+ = \{.*\bpath = "\.\..*\}$/gm, line => line.replace(/(\bversion = ")[^"]+/, `$1${version}`));
    if (next !== text) writeFileSync(file, next);
  }
  replaceOnce('packages/client/package.json', /("version": ")[^"]+/g, `$1${version}`);
  replaceOnce('packages/ui/package.json', /("version": ")[^"]+/g, `$1${version}`);
  replaceOnce('packages/ui/src/styles.ts', /(export const UI_LIBRARY_VERSION = ')[^']+/g, `$1${version}`);
  replaceOnce('contracts/spitzli/plugin/manifest/v1/ui-plugin.schema.json', /("uiLibrary": \{ "const": ")[^"]+/g, `$1${version}`);
  writeFileSync('sdk/version.json', JSON.stringify({ version }) + '\n');
}

function stamp(version) {
  if (git(['status', '--porcelain'])) throw Error('Use a clean release checkout');
  stampManifests(version, git(['ls-files', 'apps/**/Cargo.toml', 'crates/**/Cargo.toml', 'providers/**/Cargo.toml', 'examples/**/Cargo.toml']).split('\n'));
  run('cargo', ['update', '--workspace']);
  run('bun', ['run', 'plugins:generate']);
  run('bun', ['install', '--ignore-scripts']);
  run('bun', ['run', 'plugins:check']);
  if (git(['ls-files', '--others', '--exclude-standard'])) throw Error('Stamping created untracked files');
}

const rustProviders = () => Object.keys(readJson('packages/providers/catalog.json')).sort().map(id => 'spitzli-' + id);
const archive = (name, version) => join(coreCrates.includes(name) ? 'target/package' : 'sdk/rust/target/package', `${name}-${version}.crate`);

function packCrates(version, ...flags) {
  run('cargo', ['package', '--locked', '--allow-dirty', ...flags, ...coreCrates.flatMap(name => ['-p', name])]);
  run('cargo', ['package', '--locked', '--allow-dirty', ...flags, '--workspace', '--manifest-path', 'sdk/rust/Cargo.toml']);
  return [...rustProviders(), ...coreCrates].map(name => ({ name, checksum: checksum(archive(name, version)) }));
}

const targets = ['unknown-linux-gnu', 'apple-darwin', 'pc-windows-msvc']
  .flatMap(platform => ['x86_64', 'aarch64'].map(arch => `${arch}-${platform}`));

export function cliArchives(version, files) {
  parseVersion(version);
  const expected = targets.map(target => `spitzli-v${version}-${target}.tar.gz`).sort();
  if (files.length !== expected.length || !expected.every(name => files.includes(name)))
    throw Error('Expected exactly one CLI archive per supported OS and architecture at the release version');
  return expected;
}

export function installer(version, windows = false) {
  parseVersion(version);
  return readFileSync(new URL(windows ? './install.ps1' : './install.sh', import.meta.url), 'utf8').replace('@VERSION@', version);
}

export function packLauncher(version, out) {
  const stage = mkdtempSync(join(tmpdir(), 'spitzli-launcher-'));
  try {
    writeJson(join(stage, 'package.json'), {
      name: '@spitzli/cli', version, description: 'Run the versioned Spitzli Cloud CLI for Linux, macOS and Windows',
      license: 'Apache-2.0', repository: repositoryUrl, os: ['linux', 'darwin', 'win32'], cpu: ['x64', 'arm64'],
      bin: { spitzli: 'spitzli' },
    });
    writeFileSync(join(stage, 'spitzli'), readFileSync(new URL('./launcher.cjs', import.meta.url)), { mode: 0o755 });
    writeFileSync(join(stage, 'install.sh'), installer(version));
    writeFileSync(join(stage, 'install.ps1'), installer(version, true));
    copyFileSync('LICENSES/Apache-2.0.txt', join(stage, 'LICENSE'));
    return JSON.parse(execFileSync('npm', ['pack', stage, '--json', '--ignore-scripts', '--pack-destination', out], { encoding: 'utf8' }))[0];
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function build(version, sha, out) {
  if (git(['rev-parse', 'HEAD']) !== sha) throw Error('Checkout does not match the planned commit');
  stamp(version);
  mkdirSync(join(out, 'npm'), { recursive: true });
  writeFileSync(join(out, 'stamp.patch'), execFileSync('git', ['diff', '--binary'], { maxBuffer: 256 * 1024 * 1024 }));

  run('node', ['tools/pack-plugin-sdks.mjs', '--check', '--out', join(out, 'npm')]);
  const npm = readJson(join(out, 'npm/manifest.json'));
  rmSync(join(out, 'npm/manifest.json'));
  for (const pkg of ['client', 'ui']) {
    const stage = mkdtempSync(join(tmpdir(), 'core-release-npm-'));
    try {
      run('bash', ['tools/package-npm.sh', pkg, stage]);
      npm.push(...JSON.parse(execFileSync('npm', ['pack', stage, '--json', '--ignore-scripts', '--pack-destination', join(out, 'npm')], { encoding: 'utf8' })));
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  npm.push(packLauncher(version, join(out, 'npm')));
  // Sandbox pins exact versions of the providers and plugin SDK, so it goes last.
  const rank = name => ['@spitzli/plugin', '@spitzli/sandbox'].indexOf(name);
  npm.sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : 1));

  run('bun', ['run', 'cli:kit']);
  copyFileSync(kit, join(out, basename(kit)));
  const crates = packCrates(version);
  mkdirSync(join(out, 'crates'));
  for (const { name } of crates) {
    const file = archive(name, version);
    copyFileSync(file, join(out, 'crates', basename(file)));
  }
  const manifest = {
    version, sha, kit: checksum(kit), patch: checksum(join(out, 'stamp.patch')), crates,
    npm: npm.map(({ name, filename }) => ({ name, filename, integrity: integrity(join(out, 'npm', filename)) })),
  };
  if (npm.some(item => item.version !== version)) throw Error('A package has another version');
  if (npm.length !== rustProviders().length + 5) throw Error('Incomplete npm package set');
  writeJson(join(out, 'manifest.json'), manifest);
  console.log(`Built ${npm.length} npm packages and ${crates.length} crates for ${version}`);
}

function loadManifest(out) {
  const manifest = readJson(join(out, 'manifest.json'));
  if (manifest.version !== need('RELEASE_VERSION') || manifest.sha !== need('RELEASE_SHA')) throw Error('Artifacts belong to another release');
  for (const item of manifest.npm) {
    if (integrity(join(out, 'npm', item.filename)) !== item.integrity) throw Error(`Artifact changed: ${item.name}`);
  }
  for (const item of manifest.crates) {
    if (checksum(join(out, 'crates', item.name + '-' + manifest.version + '.crate')) !== item.checksum)
      throw Error(`Artifact changed: ${item.name}`);
  }
  if (checksum(join(out, 'stamp.patch')) !== manifest.patch) throw Error('Version patch changed');
  if (checksum(join(out, basename(kit))) !== manifest.kit) throw Error('CLI kit changed');
  return manifest;
}

function apply(out) {
  const manifest = loadManifest(out);
  if (git(['rev-parse', 'HEAD']) !== manifest.sha || git(['status', '--porcelain'])) throw Error('Use a clean checkout of the release commit');
  const patch = resolve(out, 'stamp.patch');
  if (readFileSync(patch).length) git(['apply', patch]);
  copyFileSync(join(out, basename(kit)), kit);
}

// License texts of everything linked into the CLI binary.
function thirdParty(target) {
  const { packages, resolve: graph } = JSON.parse(execFileSync('cargo',
    ['metadata', '--locked', '--format-version', '1', '--filter-platform', target], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
  const byId = new Map(packages.map(item => [item.id, item]));
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const seen = new Set();
  (function visit(id) {
    if (seen.has(id)) return;
    seen.add(id);
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some(({ kind }) => kind === null)) visit(dep.pkg);
  })(packages.find(item => item.name === 'spitzli-cli' && item.source === null).id);
  return [...seen].map(id => byId.get(id)).filter(item => item.source).sort((a, b) => a.name.localeCompare(b.name)).map(item => {
    const dir = dirname(item.manifest_path);
    const texts = readdirSync(dir, { withFileTypes: true })
      .filter(file => file.isFile() && /^(licen[cs]e|copying|notice|copyright)/i.test(file.name)).map(file => file.name).sort();
    return `${'='.repeat(72)}\n${item.name} ${item.version}\nLicense: ${item.license ?? 'see text'}\nSource: ${item.repository ?? 'https://crates.io/crates/' + item.name}\n\n` +
      texts.map(name => readFileSync(join(dir, name), 'utf8').trim()).join('\n\n') + '\n';
  }).join('\n');
}

function binary(target, out) {
  const version = need('RELEASE_VERSION');
  if (!targets.includes(target)) throw Error('Unknown CLI target');
  const exe = target.endsWith('-windows-msvc') ? 'spitzli.exe' : 'spitzli';
  const flags = ['--locked', '--release', '-p', 'spitzli-cli', '--target', target];
  run('cargo', ['build', ...flags]);
  run('cargo', ['test', ...flags]);
  const built = resolve('target', target, 'release', exe);
  const reported = execFileSync(built, ['--version'], { encoding: 'utf8' }).trim();
  if (reported.split(' ').at(-1) !== version) throw Error(`Unexpected CLI version: ${reported}`);
  const name = `spitzli-v${version}-${target}`;
  const stage = join(mkdtempSync(join(tmpdir(), 'core-release-cli-')), name);
  mkdirSync(stage);
  for (const [source, file] of [[built, exe], ['LICENSES/Apache-2.0.txt', 'LICENSE'], ['NOTICE', 'NOTICE'], ['apps/cli/README.md', 'README.md']])
    copyFileSync(source, join(stage, file));
  writeFileSync(join(stage, 'THIRD-PARTY-LICENSES.txt'), thirdParty(target));
  mkdirSync(out, { recursive: true });
  // The macOS and Windows runners ship BSD tar. Relative archive paths
  // also avoid interpreting Windows drive letters as remote hosts.
  const archive = name + '.tar.gz';
  const flagsTar = process.platform === 'linux'
    ? ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--use-compress-program=gzip -n', '-cf']
    : ['-czf'];
  const tar = process.platform === 'win32' ? join(need('SystemRoot'), 'System32', 'tar.exe') : 'tar';
  run(tar, [...flagsTar, archive, name], { cwd: dirname(stage) });
  const extracted = mkdtempSync(join(tmpdir(), 'cli-check-'));
  run(tar, ['-xzf', archive, '-C', extracted, name + '/' + exe], { cwd: dirname(stage) });
  const unpacked = join(extracted, name, exe);
  if (checksum(unpacked) !== checksum(built)) throw Error('CLI archive verification failed');
  run(unpacked, ['--help'], { stdio: 'ignore' });
  copyFileSync(join(dirname(stage), archive), join(out, archive));
}

// ---- registries -----------------------------------------------------------

async function registry(url) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { headers: { 'user-agent': 'core-release-script/1.0' }, signal: AbortSignal.timeout(30_000) });
    if (response.status === 404) return null;
    if (response.ok) return response.json();
    if (attempt === 5 || (response.status !== 429 && response.status < 500)) throw Error(`Registry lookup failed (${response.status}): ${url}`);
    await delay(attempt * 5000);
  }
}
const npmUrl = name => `https://registry.npmjs.org/${name.replace('/', '%2f')}`;
const crateUrl = name => `https://crates.io/api/v1/crates/${name}`;

// Published versions are immutable. Identical content is done, anything else stops the release.
export function alreadyPublished(name, expected, actual) {
  if (actual === null) return false;
  if (actual !== expected) throw Error(`${name} already exists with different content (${actual ?? 'no digest'})`);
  return true;
}

export async function registryState(manifest, lookup = registry) {
  const state = { npm: [], crates: [] };
  for (const item of manifest.npm) {
    const known = await lookup(npmUrl(item.name));
    const release = known?.versions?.[manifest.version];
    state.npm.push({ ...item, exists: Boolean(known), done: alreadyPublished(item.name, item.integrity, release ? release.dist?.integrity : null) });
  }
  for (const item of manifest.crates) {
    const known = await lookup(crateUrl(item.name));
    const release = known && await lookup(`${crateUrl(item.name)}/${manifest.version}`);
    state.crates.push({ ...item, exists: Boolean(known), done: alreadyPublished(item.name, item.checksum, release ? release.version?.checksum : null) });
    if (lookup === registry) await delay(1000);
  }
  return state;
}

// Trusted publishing cannot create a name. Report this before the tag is reserved.
export function credentialProblems(state, { npm, crates, buf }) {
  const fresh = items => items.filter(item => !item.exists).map(item => item.name);
  const problems = [];
  if (!buf) problems.push('BUF_TOKEN is missing');
  if (!npm && fresh(state.npm).length) problems.push(`NPM_BOOTSTRAP_TOKEN is missing for new packages: ${fresh(state.npm).join(', ')}`);
  if (!crates && fresh(state.crates).length) problems.push(`CRATES_BOOTSTRAP_TOKEN is missing for new crates: ${fresh(state.crates).join(', ')}`);
  return problems;
}

async function reserve(out) {
  assertDispatch();
  const manifest = loadManifest(out);
  const { version, sha } = manifest;
  const problems = credentialProblems(await registryState(manifest), {
    npm: process.env.HAS_NPM_TOKEN === 'true', crates: process.env.HAS_CRATES_TOKEN === 'true', buf: process.env.HAS_BUF_TOKEN === 'true',
  });
  if (problems.length) throw Error('Registry credentials are incomplete:\n- ' + problems.join('\n- '));
  await reserveTag(version, sha);
}

async function reserveTag(version, sha) {
  const existing = await github(`/git/ref/tags/v${version}`, { allow: [404] });
  if (existing) {
    if (existing.object.type !== 'commit' || existing.object.sha !== sha) throw Error(`v${version} points to another object`);
    return console.log(`v${version} is already reserved`);
  }
  await github('/git/refs', { method: 'POST', body: { ref: `refs/tags/v${version}`, sha } });
  console.log(`Reserved v${version} at ${sha}`);
}

async function publishNpm(out) {
  assertDispatch();
  const manifest = loadManifest(out);
  const { npm } = await registryState({ ...manifest, crates: [] });
  const temp = mkdtempSync(join(tmpdir(), 'core-release-npmrc-'));
  try {
    const bootstrap = join(temp, 'bootstrap'), trusted = join(temp, 'trusted');
    writeFileSync(bootstrap, '//registry.npmjs.org/:_authToken=${NPM_BOOTSTRAP_TOKEN}\n');
    writeFileSync(trusted, '');
    for (const item of npm) {
      if (item.done) { console.log(`${item.name} is already published`); continue; }
      const env = { ...process.env };
      if (item.exists) delete env.NPM_BOOTSTRAP_TOKEN; else need('NPM_BOOTSTRAP_TOKEN');
      run('npm', ['publish', resolve(out, 'npm', item.filename), '--registry=https://registry.npmjs.org/', '--userconfig', item.exists ? trusted : bootstrap,
        '--ignore-scripts', '--access', 'public', '--tag', 'latest', '--provenance'], { cwd: temp, env });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Asks for an OIDC token only if some pending crate already has a trusted publisher.
async function cratesAuth(out) {
  const { crates } = await registryState({ ...loadManifest(out), npm: [] });
  output({ oidc: crates.some(item => item.exists && !item.done) });
}

export function retryTime(stderr) {
  const match = /try again after ([A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} [\d:]{8} GMT)/i.exec(stderr);
  return match ? Date.parse(match[1]) : null;
}

async function publishCrates(out) {
  assertDispatch();
  const manifest = loadManifest(out);
  // Rebuild the archives without running build scripts and compare them to the verified ones.
  const packed = new Map(packCrates(manifest.version, '--no-verify').map(item => [item.name, item.checksum]));
  for (const item of manifest.crates) if (packed.get(item.name) !== item.checksum) throw Error(`${item.name} is not reproducible`);
  const { crates } = await registryState({ ...manifest, npm: [] });
  const started = Date.now();
  // Trusted publishing tokens expire after 30 minutes, jobs after six hours.
  const minutes = { trusted: 25, bootstrap: 320 };
  for (const item of crates) {
    if (item.done) { console.log(`${item.name} is already published`); continue; }
    const kind = item.exists ? 'trusted' : 'bootstrap';
    const token = need(item.exists ? 'CRATES_TRUSTED_TOKEN' : 'CRATES_BOOTSTRAP_TOKEN');
    const deadline = started + minutes[kind] * 60_000;
    const args = ['publish', '--locked', '--no-verify', '--allow-dirty', '--registry', 'crates-io', '-p', item.name,
      ...(coreCrates.includes(item.name) ? [] : ['--manifest-path', 'sdk/rust/Cargo.toml'])];
    const { CRATES_TRUSTED_TOKEN, CRATES_BOOTSTRAP_TOKEN, GITHUB_TOKEN, ...env } = process.env;
    for (;;) {
      if (Date.now() > deadline) throw Error(`Token or job time is used up before ${item.name}. Re-run the failed job`);
      const result = spawnSync('cargo', args, { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'], env: { ...env, CARGO_REGISTRY_TOKEN: token } });
      process.stderr.write(result.stderr ?? '');
      if (result.status === 0) break;
      const retry = retryTime(result.stderr ?? '');
      if (!retry) throw Error(`Publishing ${item.name} failed`);
      if (retry + 5000 > deadline) throw Error(`crates.io accepts ${item.name} after ${new Date(retry).toISOString()}. Re-run the failed job then`);
      console.log(`Waiting for the crates.io limit until ${new Date(retry).toISOString()}`);
      await delay(Math.max(0, retry - Date.now()) + 5000);
    }
    for (let attempt = 1; ; attempt++) {
      const release = await registry(`${crateUrl(item.name)}/${manifest.version}`);
      if (alreadyPublished(item.name, item.checksum, release ? release.version?.checksum : null)) break;
      if (attempt === 10) throw Error(`${item.name} is not visible on crates.io yet. Re-run the failed job`);
      await delay(3000);
    }
  }
}

// ---- GitHub Release -------------------------------------------------------

async function finish(out, notes, assets) {
  assertDispatch();
  const manifest = loadManifest(out);
  const tag = 'v' + manifest.version;
  const files = cliArchives(manifest.version, readdirSync(assets));
  if (process.env.ARCHIVES_ONLY === 'true') {
    const main = await github('/commits/main');
    if (main.sha !== manifest.sha || main.sha !== need('GITHUB_SHA')) throw Error('main changed during build');
    await reserveTag(manifest.version, manifest.sha);
  } else {
    const state = await registryState(manifest);
    const missing = [...state.npm, ...state.crates].filter(item => !item.done).map(item => item.name);
    if (missing.length) throw Error('Registries are incomplete: ' + missing.join(', '));
  }
  if (await github(`/releases/tags/${tag}`, { allow: [404] })) return console.log(`${tag} is already released`);
  if ((await github('/releases?per_page=100')).some(item => item.draft && item.tag_name === tag))
    throw Error('Inspect the existing release draft before continuing');
  copyFileSync(join(out, 'manifest.json'), join(assets, 'release-manifest.json'));
  const bundle = 'spitzli-sdks-' + tag + '.tar.gz';
  run('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--use-compress-program=gzip -n',
    '-cf', resolve(assets, bundle), '-C', out, 'crates', 'npm']);
  const launcher = manifest.npm.find(item => item.name === '@spitzli/cli');
  if (!launcher) throw Error('Missing npm CLI launcher');
  copyFileSync(join(out, 'npm', launcher.filename), join(assets, launcher.filename));
  writeFileSync(join(assets, 'install.sh'), installer(manifest.version));
  writeFileSync(join(assets, 'install.ps1'), installer(manifest.version, true));
  files.push('release-manifest.json', bundle, 'install.sh', 'install.ps1', launcher.filename);
  if (process.env.ARCHIVES_ONLY === 'true')
    appendFileSync(notes, '\n\nThis run published the Linux, macOS and Windows CLI and package archives to GitHub only. Check the package registries separately for availability.\n');
  writeFileSync(join(assets, 'SHA256SUMS'), files.map(name => `${checksum(join(assets, name))}  ${name}\n`).join(''));
  files.push('SHA256SUMS');
  run('gh', ['release', 'create', tag, '--repo', repository, '--verify-tag', '--latest', '--title', `Spitzli Cloud ${manifest.version}`,
    '--notes-file', notes, ...files.map(name => join(assets, name))]);
}

const commands = {
  plan, stamp, build, apply, binary, reserve, finish,
  'publish-npm': publishNpm, 'crates-auth': cratesAuth, 'publish-crates': publishCrates,
};
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (!commands[command]) throw Error('Commands: ' + Object.keys(commands).join(', '));
    // Release directories are relative to the caller, which is also the release checkout.
    await commands[command](...args.map(arg => /^\.{0,2}\//.test(arg) ? resolve(arg) : arg));
  } catch (error) {
    console.error(process.env.GITHUB_ACTIONS ? '::error::' + error.message.replaceAll('%', '%25').replaceAll('\n', '%0A') : error.message);
    process.exitCode = 1;
  }
}
