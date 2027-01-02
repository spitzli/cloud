import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliArchives, installer, packLauncher, alreadyPublished, compareVersions, credentialProblems, gateProblems, planVersion, registryState, retryTime, selectRelease, stableVersions, stampManifests } from './core-release.mjs';

const alphas = ['v0.1.0-alpha.1', 'v0.1.0-alpha.5'];

test('orders stable versions and ignores old and package tags', () => {
  expect(stableVersions([...alphas, 'v0.10.0', 'v0.2.0', 'npm/cloud/v9.0.0', 'v01.0.0'])).toEqual(['0.2.0', '0.10.0']);
  expect(compareVersions('1.0.0', '0.99.0')).toBeGreaterThan(0);
});

test('selects a new release or resumes only the latest tag', () => {
  const select = values => selectRelease({ head: 'HEAD', resume: '', tags: alphas, headTags: [], ...values });
  expect(select({})).toEqual({ version: null, ref: 'HEAD', previous: null });
  const tags = [...alphas, 'v0.1.0', 'v0.2.0'];
  expect(select({ tags })).toEqual({ version: null, ref: 'HEAD', previous: '0.2.0' });
  expect(select({ tags, headTags: ['v0.2.0'] })).toEqual({ version: '0.2.0', ref: 'v0.2.0', previous: '0.1.0' });
  expect(select({ tags, resume: 'v0.2.0' }).previous).toBe('0.1.0');
  expect(() => select({ tags, resume: '0.1.0' })).toThrow('is newer');
  expect(() => select({ tags, resume: '0.3.0' })).toThrow('does not exist');
  expect(() => select({ tags, resume: '$(id)' })).toThrow('stable version');
});

test('the release gate reports every missing protection', () => {
  const environment = {
    protection_rules: [{ type: 'required_reviewers', reviewers: [{}] }],
    deployment_branch_policy: { custom_branch_policies: true },
  };
  const open = { enabled: 'true', protectedRef: 'true', environment, branches: [{ name: 'main', type: 'branch' }], checks: true, previous: null };
  expect(gateProblems(open)).toEqual([]);
  expect(gateProblems({ checks: false })).toHaveLength(4);
  expect(gateProblems({ ...open, environment: { protection_rules: [], deployment_branch_policy: null } })).toHaveLength(2);
  expect(gateProblems({ ...open, branches: [{ name: '*' }] })).toHaveLength(1);
  expect(gateProblems({ ...open, branches: [{ name: 'main', type: 'tag' }] })).toHaveLength(1);
  expect(gateProblems({ ...open, previous: '0.1.0', previousRelease: null })).toHaveLength(1);
  expect(gateProblems({ ...open, previous: '0.1.0', previousRelease: true })).toEqual([]);
});

test('reruns accept identical artifacts only', async () => {
  expect(alreadyPublished('x', 'a', null)).toBeFalse();
  expect(alreadyPublished('x', 'a', 'a')).toBeTrue();
  expect(() => alreadyPublished('x', 'a', 'b')).toThrow('different content');
  expect(() => alreadyPublished('x', 'a', undefined)).toThrow('no digest');

  const remote = {
    'https://registry.npmjs.org/@spitzli%2fdone': { versions: { '0.1.0': { dist: { integrity: 'n' } } } },
    'https://registry.npmjs.org/@spitzli%2fold': { versions: {} },
    'https://crates.io/api/v1/crates/done': {},
    'https://crates.io/api/v1/crates/done/0.1.0': { version: { checksum: 'c' } },
  };
  const manifest = {
    version: '0.1.0',
    npm: ['done', 'old', 'new'].map(id => ({ name: '@spitzli/' + id, integrity: 'n' })),
    crates: ['done', 'new'].map(name => ({ name, checksum: 'c' })),
  };
  const state = await registryState(manifest, url => Promise.resolve(remote[url] ?? null));
  expect(state.npm.map(({ exists, done }) => [exists, done])).toEqual([[true, true], [true, false], [false, false]]);
  expect(state.crates.map(({ exists, done }) => [exists, done])).toEqual([[true, true], [false, false]]);
  expect(credentialProblems(state, { npm: true, crates: true, buf: true })).toEqual([]);
  expect(credentialProblems(state, {}).join()).toContain('new packages: @spitzli/new');
});

test('reads the crates.io retry time', () => {
  expect(retryTime('Please try again after Mon, 28 Dec 2026 12:10:00 GMT and see https://crates.io/docs/rate-limits'))
    .toBe(Date.UTC(2026, 11, 28, 12, 10));
  expect(retryTime('error: unauthorized')).toBeNull();
});

test('stamps every manually versioned manifest', () => {
  const root = join(import.meta.dir, '../..'), temp = mkdtempSync(join(tmpdir(), 'core-stamp-')), cwd = process.cwd();
  const files = ['Cargo.toml', 'crates/cloud-sdk/Cargo.toml', 'apps/cli/Cargo.toml', 'apps/server/Cargo.toml', 'crates/provider/Cargo.toml', 'packages/client/package.json', 'packages/ui/package.json', 'packages/ui/src/styles.ts', 'sdk/version.json', 'contracts/spitzli/plugin/manifest/v1/ui-plugin.schema.json'];
  try {
    for (const file of files) cpSync(join(root, file), join(temp, file));
    process.chdir(temp);
    stampManifests('7.8.9', files.slice(2, 5));
    expect(files.map(file => readFileSync(file, 'utf8').split('7.8.9').length - 1)).toEqual([1, 1, 2, 1, 1, 1, 1, 1, 1, 1]);
  } finally {
    process.chdir(cwd);
    rmSync(temp, { recursive: true });
  }
});

// The dependencies are separate from the workspace. The release workflow installs them.
describe.skipIf(!existsSync(join(import.meta.dir, 'node_modules')))('semantic-release plan', () => {
  let source, baseline;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: source, encoding: 'utf8' }).trim();
  const commit = message => { git('commit', '--quiet', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
  const plan = values => planVersion({ source, ref: 'HEAD', previous: null, omit: null, baseline, ...values });
  beforeAll(() => {
    source = mkdtempSync(join(tmpdir(), 'core-plan-'));
    git('init', '--quiet', '-b', 'main');
    commit('feat: previous product');
    git('tag', 'v0.1.0-alpha.5');
    baseline = commit('Start Core');
  });
  afterAll(() => rmSync(source, { recursive: true }));

  test('starts at 0.2.0, then follows Conventional Commits and resumes unchanged', async () => {
    commit('docs: nothing to release');
    expect(await plan()).toBeNull();
    commit('fix: only a fix');
    await expect(plan()).rejects.toThrow('must be 0.2.0');
    const first = commit('feat!: initial contract');
    const release = await plan();
    expect(release).toMatchObject({ version: '0.2.0', sha: first });
    expect(release.notes).toContain('initial contract');
    expect(release.notes).toContain('https://github.com/spitzli/cloud/commit/');
    expect(release.notes).not.toContain('previous product');
    expect(release.notes).not.toContain('v0.1.0');

    git('tag', 'v0.2.0');
    expect(await plan({ previous: '0.2.0' })).toBeNull();
    commit('fix(cli): later');
    expect(await plan({ previous: '0.2.0' })).toMatchObject({ version: '0.2.1' });
    expect(await plan({ ref: 'v0.2.0', omit: '0.2.0' })).toMatchObject({ version: '0.2.0', sha: first });
    commit('feat: more');
    expect((await plan({ previous: '0.2.0' })).version).toBe('0.3.0');
    commit('feat!: break it');
    expect((await plan({ previous: '0.2.0' })).version).toBe('0.3.0');
    expect(git('tag')).toBe('v0.1.0-alpha.5\nv0.2.0');
  }, 60_000);
});

test('the release requires the exact set of native CLI archives', () => {
  const files = ['unknown-linux-gnu','apple-darwin','pc-windows-msvc']
    .flatMap(os => ['aarch64','x86_64'].map(cpu => `spitzli-v0.2.1-${cpu}-${os}.tar.gz`));
  expect(cliArchives('0.2.1', files)).toHaveLength(6);
  for (const invalid of [files.slice(1), [...files, files[0]], [...files.slice(1), files[1]], files.map(f => f.replace('0.2.1', '0.2.0'))])
    expect(() => cliArchives('0.2.1', invalid)).toThrow('exactly one CLI archive');
  const ps = installer('0.2.1', true);
  expect(ps).toContain("$version = '0.2.1'");
  expect(ps).toContain('Get-FileHash');
  expect(ps).not.toContain('@VERSION@');
});

for (const [os, arch, target] of [
  ['Linux', 'x86_64', 'x86_64-unknown-linux-gnu'], ['Linux', 'aarch64', 'aarch64-unknown-linux-gnu'],
  ['Darwin', 'x86_64', 'x86_64-apple-darwin'], ['Darwin', 'arm64', 'aarch64-apple-darwin'],
]) test(`installer and npm launcher check ${target} and preserve CLI arguments`, () => {
  const temp = mkdtempSync(join(tmpdir(), 'cli-release-'));
  const name = 'spitzli-v0.1.0-' + target;
  const env = { ...process.env, PATH: temp + ':' + process.env.PATH, FIXTURE: temp,
    SPITZLI_INSTALL_DIR: join(temp, 'my bin'), XDG_CACHE_HOME: join(temp, 'cache') };
  const exec = (command, ...args) => execFileSync(command, args, { cwd: temp, env, encoding: 'utf8', stdio: 'pipe' });
  const script = (file, body) => writeFileSync(join(temp, file), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 });
  try {
    script('uname', `case "$1" in -s) echo ${os};; -m) echo ${arch};; esac`);
    script('curl', 'test "$6" = "https://github.com/spitzli/cloud/releases/download/v0.1.0/${6##*/}"\ncp "$FIXTURE/${6##*/}" "$8"');
    mkdirSync(join(temp, name));
    script(name + '/spitzli', 'if [ "$1" = --version ]; then echo "spitzli 0.1.0"; else printf "<%s>" "$@"; fi');
    exec('tar', '-czf', name + '.tar.gz', name);
    writeFileSync(join(temp, 'SHA256SUMS'), exec('sha256sum', name + '.tar.gz'));
    writeFileSync(join(temp, 'install.sh'), installer('0.1.0'));
    exec('sh', 'install.sh');
    const installed = join(env.SPITZLI_INSTALL_DIR, 'spitzli');
    expect(exec(installed, '--version')).toBe('spitzli 0.1.0\n');
    const cli = packLauncher('0.1.0', temp);
    expect(cli.filename).toBe('spitzli-cli-0.1.0.tgz');
    exec('tar', '-xzf', cli.filename);
    const metadata = JSON.parse(readFileSync(join(temp, 'package/package.json')));
    expect(metadata.os).toEqual(['linux', 'darwin', 'win32']);
    expect(metadata.cpu).toEqual(['x64', 'arm64']);
    expect(readFileSync(join(temp, 'package/install.ps1'), 'utf8')).toBe(installer('0.1.0', true));
    expect(exec('./package/spitzli', 'plugin', 'create', '--name', 'Invoice status')).toBe('<plugin><create><--name><Invoice status>');
    const sums = readFileSync(join(temp, 'SHA256SUMS'), 'utf8');
    for (const broken of ['', sums + sums]) {
      writeFileSync(join(temp, 'SHA256SUMS'), broken);
      expect(() => exec('sh', 'install.sh')).toThrow();
    }
    writeFileSync(join(temp, 'SHA256SUMS'), sums);
    writeFileSync(join(temp, name + '.tar.gz'), 'invalid');
    expect(() => exec('sh', 'install.sh')).toThrow();
    expect(exec(installed, '--version')).toBe('spitzli 0.1.0\n');
    expect(exec('./package/spitzli', '--version')).toBe('spitzli 0.1.0\n');
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 30_000);
