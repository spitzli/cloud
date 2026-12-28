import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alreadyPublished, compareVersions, credentialProblems, gateProblems, planVersion, registryState, retryTime, selectRelease, stableVersions, stampManifests } from './core-release.mjs';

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
  const files = ['Cargo.toml', 'crates/cloud-sdk/Cargo.toml', 'apps/cli/Cargo.toml', 'apps/server/Cargo.toml', 'crates/provider/Cargo.toml', 'packages/client/package.json', 'packages/ui/package.json', 'packages/ui/src/styles.ts', 'sdk/version.json'];
  try {
    for (const file of files) cpSync(join(root, file), join(temp, file));
    process.chdir(temp);
    stampManifests('7.8.9', files.slice(2, 5));
    expect(files.map(file => readFileSync(file, 'utf8').split('7.8.9').length - 1)).toEqual([1, 1, 2, 1, 1, 1, 1, 1, 1]);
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

  test('starts at 0.1.0, then follows Conventional Commits and resumes unchanged', async () => {
    commit('docs: nothing to release');
    expect(await plan()).toBeNull();
    commit('fix: only a fix');
    await expect(plan()).rejects.toThrow('must be 0.1.0');
    const first = commit('feat!: initial contract');
    const release = await plan();
    expect(release).toMatchObject({ version: '0.1.0', sha: first });
    expect(release.notes).toContain('initial contract');
    expect(release.notes).toContain('https://github.com/spitzli/cloud/commit/');
    expect(release.notes).not.toContain('previous product');
    expect(release.notes).not.toContain('v0.0.0');

    git('tag', 'v0.1.0');
    expect(await plan({ previous: '0.1.0' })).toBeNull();
    commit('fix(cli): later');
    expect(await plan({ previous: '0.1.0' })).toMatchObject({ version: '0.1.1' });
    expect(await plan({ ref: 'v0.1.0', omit: '0.1.0' })).toMatchObject({ version: '0.1.0', sha: first });
    commit('feat: more');
    expect((await plan({ previous: '0.1.0' })).version).toBe('0.2.0');
    commit('feat!: break it');
    expect((await plan({ previous: '0.1.0' })).version).toBe('1.0.0');
    expect(git('tag')).toBe('v0.1.0\nv0.1.0-alpha.5');
  }, 60_000);
});
