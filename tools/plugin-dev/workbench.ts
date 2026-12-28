import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const app = fileURLToPath(new URL('../../apps/plugin-workbench/', import.meta.url));
export async function assets(watching: boolean, ui?: string): Promise<{ panel: string; script: string }> {
  if (
    ui &&
    (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/(?:lab(?:\/preview)?)?$/.test(ui) ||
      Number(new URL(ui).port) > 65535)
  )
    throw Error('Invalid local lab address');
  // A unique directory keeps concurrent CLI sessions and failed reloads independent.
  const stage = await mkdtemp(join(app, '.workbench-'));
  try {
    const out = join(stage, 'assets');
    await promisify(execFile)('bun', ['--no-env-file', 'build.ts'], {
      cwd: app,
      timeout: 60000,
      maxBuffer: 1048576,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, WORKBENCH_OUT: relative(app, out) },
    });
    const [html, script] = await Promise.all(
      ['index.html', 'panel.js'].map((file) => readFile(join(out, file), 'utf8')),
    );
    if (!html?.includes('id="workbench"') || !html.includes('src="/panel.js"') || !script)
      throw Error('Incomplete plugin workbench build');
    if (
      (html.match(/<script\b/g) ?? []).length !== 1 ||
      !html.includes('<script type="module" src="/panel.js"></script>')
    )
      throw Error('The workbench must use exactly one same-origin script');
    const panel = html.replace(
      '<body>',
      '<body' + (watching ? ' data-watch=""' : '') + (ui ? ' data-ui="' + ui + '"' : '') + '>',
    );
    return { panel, script };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
