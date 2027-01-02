#!/usr/bin/env node
// Keep credentials and user arguments out of the installation shell.
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  return result.status ?? 1;
}

const args = process.argv.slice(2);
if (process.platform === 'win32') {
  const dir = join(process.env.LOCALAPPDATA, 'Spitzli', 'cli', require('./package.json').version, process.arch);
  const exe = join(dir, 'spitzli.exe');
  if (!existsSync(exe)) {
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const status = run(shell, ['-NoProfile', '-NonInteractive', '-File', join(__dirname, 'install.ps1')],
      { env: { ...process.env, SPITZLI_INSTALL_DIR: dir }, stdio: ['ignore', 'ignore', 'inherit'] });
    if (status !== 0) process.exit(status);
  }
  process.exitCode = run(exe, args);
} else {
  process.exitCode = run('sh', [join(__dirname, 'install.sh'), '--exec', ...args]);
}
