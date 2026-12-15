// Single-process reference adapter for operator-approved deployment bundles.
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [approvalFile, tokenFile, stateDirectory, port] = Bun.argv.slice(2);
if (!approvalFile || !tokenFile || !stateDirectory || !port || !/^[1-9][0-9]{0,4}$/.test(port)) {
  throw new Error('Usage: bun reconciler.ts APPROVAL TOKEN_FILE PRIVATE_STATE_DIR PORT');
}
const { plan, pin } = JSON.parse(readFileSync(approvalFile, 'utf8'));
if (!['helm', 'compose', 'iac'].includes(plan.engine) || !/^[a-f0-9]{64}$/.test(pin)
    || !/^[a-f0-9]{64}$/.test(plan.sha256)) throw new Error('Invalid approved plan');
const token = readFileSync(tokenFile, 'utf8').trimEnd();
if (token.length < 32 || (statSync(tokenFile).mode & 0o077)) throw new Error('Require a private token file');
const expected = Buffer.from('Bearer ' + token);
const root = resolve(stateDirectory);
mkdirSync(root, { mode: 0o700, recursive: true });
if (statSync(root).mode & 0o077) throw new Error('Require a private state directory');

async function provision(organization: string, artifact: Buffer) {
  const name = 'spitzli-' + organization;
  const cwd = join(root, name);
  mkdirSync(cwd, { mode: 0o700, recursive: true });
  const marker = join(cwd, 'approved-plan');
  if (!existsSync(marker)) writeFileSync(marker, pin, { flag: 'wx', mode: 0o600 });
  if (readFileSync(marker, 'utf8') !== pin) throw new Error('Plan conflict');
  const receipt = join(cwd, 'completed-plan');
  if (existsSync(receipt) && readFileSync(receipt, 'utf8') === pin) return;
  const env = { ...process.env, SPITZLI_ORGANIZATION: organization };
  async function run(cmd: string[]) {
    const child = Bun.spawn(cmd, { env, cwd, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    const timeout = setTimeout(() => child.kill('SIGTERM'), 600_000);
    const status = await child.exited;
    clearTimeout(timeout);
    if (status !== 0) throw new Error('Reconciliation failed');
  }
  if (plan.engine === 'compose') {
    writeFileSync(join(cwd, 'compose.yaml'), artifact, { mode: 0o600 });
    await run(['docker', 'compose', '--project-name', name, '-f', 'compose.yaml', 'up', '--detach', '--wait', '--no-build']);
  } else if (plan.engine === 'helm') {
    writeFileSync(join(cwd, 'chart.tgz'), artifact, { mode: 0o600 });
    await run(['helm', 'upgrade', '--install', name, './chart.tgz', '--namespace', name, '--create-namespace',
      '--set-string', 'spitzli.organization=' + organization, '--wait', '--timeout', '5m']);
  } else {
    writeFileSync(join(cwd, 'main.tf'), artifact, { mode: 0o600 });
    await run(['tofu', 'init', '-input=false']);
    await run(['tofu', 'apply', '-input=false', '-auto-approve', '-var', 'organization=' + organization]);
  }
  writeFileSync(receipt + '.tmp', pin, { mode: 0o600 });
  renameSync(receipt + '.tmp', receipt);
}

const active = new Map<string, Promise<boolean>>();
Bun.serve({
  hostname: '127.0.0.1', port: Number(port), maxRequestBodySize: 24 * 1024 * 1024,
  idleTimeout: 35,
  async fetch(request) {
    const auth = Buffer.from(request.headers.get('authorization') ?? '');
    const organization = /^\/v1\/installations\/([1-9][0-9]{0,18})$/.exec(new URL(request.url).pathname)?.[1];
    if (request.method !== 'PUT' || !organization || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      return new Response(null, { status: 404 });
    }
    const key = organization + '-' + pin;
    const body = await request.json().catch(() => null);
    if (body?.tenant?.organization !== organization || body.pin !== pin || typeof body.artifact !== 'string'
      || request.headers.get('idempotency-key') !== key) return new Response(null, { status: 409 });
    const artifact = Buffer.from(body.artifact, 'base64');
    if (createHash('sha256').update(artifact).digest('hex') !== plan.sha256) return new Response(null, { status: 409 });
    let job = active.get(key);
    if (!job) {
      job = provision(organization, artifact).then(() => true, () => false);
      active.set(key, job);
    }
    const done = await Promise.race([job, Bun.sleep(20000).then(() => undefined)]);
    if (done === undefined) return new Response(null, { status: 202 });
    if (active.get(key) === job) active.delete(key);
    return done ? new Response(null, { headers: { 'x-spitzli-ready': key } }) : new Response(null, { status: 503 });
  },
});
