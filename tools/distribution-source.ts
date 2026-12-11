import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sourceDirectory } from './plugin-sources.js';

function command(cwd: string, executable: string, args: string[]): string {
  const result = spawnSync(executable, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} ${args[0]} failed`);
  return result.stdout;
}

type Revision = { path: string; commit: string; repository?: string };

export function archiveSource(checkout: string, revision: string, scratch: string, output: string, plugins: Revision[] = []): Revision[] {
  const content = join(scratch, 'source-content');
  const top = `spitzli-cloud-${revision}`;
  mkdirSync(join(content, top), { recursive: true, mode: 0o755 });
  const part = join(scratch, 'git-archive.tar');
  if (command(checkout, 'git', ['rev-parse', 'HEAD']).trim() !== revision) {
    throw new Error('Core source revision mismatch');
  }
  if (command(checkout, 'git', ['ls-tree', '-rz', revision]).split('\0').some(entry => entry.startsWith('160000 '))) {
    throw new Error('External source must be materialized from plugins.lock.json');
  }
  command(checkout, 'git', ['archive', '--format=tar', `--prefix=${top}/`, `--output=${part}`, revision]);
  command(content, 'tar', ['-xf', part, '--no-same-owner']);
  if (plugins.length) {
    cpSync(join(checkout, sourceDirectory), join(content, top, sourceDirectory), { recursive: true, errorOnExist: true });
  }
  const revisions: Revision[] = [{ path: '.', commit: revision }, ...plugins];
  writeFileSync(join(content, top, 'SOURCE-REVISIONS.json'), JSON.stringify(revisions, null, 2) + '\n', { flag: 'wx' });
  command(content, 'tar', [
    '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--use-compress-program=gzip -n', '-cf', output, '--', top,
  ]);
  return revisions;
}

type Package = {
  name: string;
  version: string;
  source: string | null;
  manifest_path: string;
  license: string | null;
  license_file: string | null;
};

type UpstreamNotices = {
  repository: string;
  revision: string;
  packages: Record<string, string>;
  files: string[];
};

function noticeFiles(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return noticeFiles(root, path);
    if (entry.isFile() && /^(?:licen[cs]e|notice|copying|unlicense|copyright)(?:[-_].*|\.(?:txt|md|rst)|$)/i.test(entry.name)) {
      return [relative(root, path)];
    }
    return [];
  });
}

function packageKey(name: string, version: string) {
  return `${name}@${version}`;
}

export function copyDependencyNotices(checkout: string, output: string, cargoArgs: string[]) {
  const host = /^host: (.+)$/m.exec(command(checkout, 'rustc', ['-vV']))?.[1];
  if (!host) throw new Error('Rust host target unavailable');
  const lines = command(checkout, 'cargo', [
    'tree', ...cargoArgs, '--target', host, '-e', 'normal,build', '--prefix', 'none', '--format', '{p}\t{l}',
  ]).split('\n').filter(line => line.trim().length > 0);
  const selected = new Set(lines.map(line => {
    const match = /^(\S+) v(\S+)\b/.exec(line);
    if (!match) throw new Error('Unexpected Cargo dependency inventory entry');
    return packageKey(match[1]!, match[2]!);
  }));
  const { packages } = JSON.parse(command(checkout, 'cargo', [
    'metadata', '--locked', '--format-version', '1', '--filter-platform', host,
  ])) as { packages: Package[] };
  const notices = join(output, 'dependency-notices');
  mkdirSync(notices, { mode: 0o755 });
  const retained = join(checkout, 'LICENSES/dependencies');
  const upstream = JSON.parse(readFileSync(join(retained, 'index.json'), 'utf8')) as UpstreamNotices[];
  const inventory = packages.filter(pkg => selected.has(packageKey(pkg.name, pkg.version)))
    .sort((a, b) => packageKey(a.name, a.version).localeCompare(packageKey(b.name, b.version)))
    .map(pkg => {
      const copied: string[] = [];
      let provenance: { repository: string; revision: string } | undefined;
      if (pkg.source) {
        const packageRoot = realpathSync(dirname(pkg.manifest_path));
        const candidates = new Set(noticeFiles(packageRoot));
        if (pkg.license_file) {
          const declared = relative(packageRoot, resolve(packageRoot, pkg.license_file));
          if (declared && !isAbsolute(declared) && declared !== '..' && !declared.startsWith(`..${sep}`)) {
            candidates.add(declared);
          }
        }
        for (const name of [...candidates].sort()) {
          const source = join(packageRoot, name);
          if (!existsSync(source) || !lstatSync(source).isFile() || !realpathSync(source).startsWith(packageRoot + sep)) continue;
          const destination = join(notices, packageKey(pkg.name, pkg.version), name);
          mkdirSync(dirname(destination), { recursive: true });
          copyFileSync(source, destination);
          copied.push(relative(output, destination));
        }
        // Some crates.io archives omit their upstream repository's notices.
        const pinned = upstream.find(item => item.packages[pkg.name] === pkg.version);
        if (pinned) {
          const info = JSON.parse(readFileSync(join(packageRoot, '.cargo_vcs_info.json'), 'utf8'));
          if (info.git?.sha1 !== pinned.revision) {
            throw new Error(`Upstream notice revision does not match ${packageKey(pkg.name, pkg.version)}`);
          }
          provenance = { repository: pinned.repository, revision: pinned.revision };
          for (const name of pinned.files) {
            const destination = join(notices, packageKey(pkg.name, pkg.version), 'upstream', name);
            mkdirSync(dirname(destination), { recursive: true });
            copyFileSync(join(retained, name), destination);
            copied.push(relative(output, destination));
          }
        }
      }
      return { name: pkg.name, version: pkg.version, license: pkg.license, source: pkg.source ?? 'included source', upstream: provenance, notices: copied };
    });
  const recorded = new Set(inventory.map(pkg => packageKey(pkg.name, pkg.version)));
  if ([...selected].some(key => !recorded.has(key))) {
    throw new Error('Cargo dependency inventory and metadata disagree');
  }
  writeFileSync(join(output, 'dependency-licenses.json'), JSON.stringify({ target: host, packages: inventory }, null, 2) + '\n');
}
