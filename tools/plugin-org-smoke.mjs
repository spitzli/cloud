// Exercise the real semantic-release plugins in a disposable, offline local repository.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const work = mkdtempSync(resolve('.sandbox/plugin-semantic/rehearsal-'));
const repo = join(work, 'repo');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const read = file => readFileSync(join(work, file), 'utf8');
const save = (path, data) => writeFileSync(join(repo, path), data);
const commit = (version, message) => {
  save('package.json', JSON.stringify({ version }));
  git('add', '.');
  git('commit', '--allow-empty', '--no-gpg-sign', '-qm', message);
};
function run(version, overrides = {}, failure = false) {
  const env = {
    ...process.env, RUNNER_TEMP: work, GITHUB_REPOSITORY: 'cloud-plugin/example',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: git('rev-parse', 'HEAD'), REQUESTED_VERSION: version, PUBLISH: 'true',
    GITHUB_OUTPUT: join(work, 'out'), GITHUB_STEP_SUMMARY: join(work, 'summary'), ...overrides,
  };
  writeFileSync(env.GITHUB_OUTPUT, '');
  const result = spawnSync(process.execPath, [join(work, 'release.mjs')], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(result.status !== 0, failure, result.stderr + result.stdout);
  assert.equal(read('out'), failure || env.PUBLISH !== 'true' ? '' : 'tag=v' + version + '\n');
  return result.stdout;
}

try {
  mkdirSync(join(repo, '.github'), { recursive: true });
  copyFileSync('tools/plugin-release/release.mjs', join(work, 'release.mjs'));
  copyFileSync('tools/plugin-release/versions.py', join(repo, '.github/versions.py'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Release rehearsal');
  commit('0.1.0', 'feat: add example');
  run('0.1.0');
  assert.match(read('CHANGELOG.md'), /add example/);
  run('0.1.0', { GITHUB_REF: 'refs/heads/topic' }, true);
  run('0.1.0', { GITHUB_EVENT_NAME: 'push' }, true);
  run('0.1.0', { GITHUB_SHA: '0'.repeat(40) }, true);
  run('0.2.0', {}, true);
  git('tag', 'v0.1.0');
  run('0.1.0', {}, true);
  commit('0.1.0', 'fix: handle an empty page');
  assert.match(run('', { PUBLISH: 'false' }), /proposed 0\.1\.1/);
  run('0.1.1', {}, true);
  commit('0.1.1', 'chore: align release version');
  run('0.1.1');
  assert.match(read('CHANGELOG.md'), /handle an empty page/);
  assert.doesNotMatch(read('CHANGELOG.md'), /add example/);
  git('tag', 'v0.1.1');
  save('.github/catalog.json', JSON.stringify({
    name: 'example', description: 'Demo', kind: 'service', capabilities: ['read'],
  }));
  commit('0.2.0', 'feat: discover examples');
  run('0.2.0', {}, true);
  mkdirSync(join(repo, 'assets'));
  save('assets/icon.svg', '<svg/>');
  save('README.md', '# Demo');
  commit('0.2.0', 'docs: add catalog resources');
  run('0.2.0');
  assert.deepEqual(JSON.parse(read('tabularium.json')), {
    name: 'example', description: 'Demo', kind: 'service', capabilities: ['read'],
    sourceRepo: 'https://github.com/cloud-plugin/example', revision: git('rev-parse', 'HEAD'),
    binding: 'core-distribution', catalogOnly: true, readme: 'README.md', icon: 'assets/icon.svg', version: '0.2.0',
  });
  git('tag', 'v0.2.0');
  save('.github/catalog.json', JSON.stringify({
    name: 'example', description: 'Demo', kind: 'greenfield-embedded',
  }));
  commit('0.3.0', 'feat!: require explicit scope');
  run('0.3.0', {}, true);
  const manifest = 'name: example\nversion: 0.3.0\n';
  save('plugin.yml', manifest);
  commit('0.3.0', 'chore: include embedded manifest');
  run('0.3.0');
  const embedded = JSON.parse(read('tabularium.json'));
  assert.equal(embedded.runtimeManifestSha256, createHash('sha256').update(manifest).digest('hex'));
  assert.ok(!('capabilities' in embedded));
  // Once a project has declared 1.0, breaking changes bump the major version.
  git('tag', 'v1.0.0');
  save('plugin.yml', 'name: example\nversion: 2.0.0\n');
  commit('2.0.0', 'feat!: change the scope format');
  run('2.0.0');
  console.log('Semantic release rehearsal passed for initial, patch, minor, major, catalog and negative cases.');
} finally {
  rmSync(work, { recursive: true, force: true });
}
