import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

function dependencyNames(dir: string) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  return Object.keys(pkg.dependencies ?? {});
}

// The frozen workspace install has the exact package contents, even when the
// runner has no cached registry manifests. Only stage them in the test consumer.
function localDependencies(sources: string[], bundled: Set<string>, extra: string[] = []) {
  const paths = new Map<string, string>();
  function visit(name: string, from: string) {
    if (bundled.has(name) || paths.has(name)) return;
    let base = from;
    while (!existsSync(join(base, 'node_modules', name, 'package.json'))) {
      if (base === dirname(base)) throw Error('Missing local dependency ' + name);
      base = dirname(base);
    }
    const dir = realpathSync(join(base, 'node_modules', name));
    paths.set(name, dir);
    for (const child of dependencyNames(dir)) visit(child, dir);
  }
  for (const source of sources) {
    for (const name of dependencyNames(source)) visit(name, source);
  }
  for (const name of extra) visit(name, resolve(import.meta.dirname, '..'));
  return [...paths.values()];
}

// npm 10 can run prepare scripts for local directories even with --ignore-scripts.
// Install tarballs so that the test only consumes already-built files.
export function installSdkConsumer(work: string, packages: string[], sources: string[], bundled: Set<string>, extra: string[] = []) {
  writeFileSync(join(work, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const deps = localDependencies(sources, bundled, extra);
  const archives = [...packages, ...deps].map((dir, index) => {
    if (dir.endsWith('.tgz')) return dir;
    const archive = join(work, `dependency-${index}.tgz`);
    execFileSync('tar', ['-czf', archive, '--exclude=node_modules', '-C', dirname(dir), basename(dir)]);
    return archive;
  });
  execFileSync('npm', [
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier',
    '--package-lock=false', '--cache', join(work, 'npm-cache'), ...archives,
  ], { cwd: work, stdio: 'inherit' });
}

export function installExtensionSdk(work: string, core: string, extension?: string) {
  const packages = [join(core, 'packages/client')];
  if (extension) packages.push(join(extension, 'packages/project-status-client'));
  installSdkConsumer(work, packages, [resolve(import.meta.dirname, '../packages/client')], new Set());
}
