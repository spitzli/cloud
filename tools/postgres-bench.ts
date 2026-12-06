import { writeFileSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { asRecord, image } from '../tests/client';

type Core = { origin: string; stop: (signal?: 'SIGKILL') => Promise<void> };
type Context = {
  postgres: string;
  database: string;
  fixture: string;
  project: string;
  token: string;
  pg: (dsn: string, sql: string) => string;
  launchCore: (dsn: string, fixture: string) => Promise<Core>;
  bootstrap: (dsn: string) => string;
  until: (label: string, check: () => boolean | Promise<boolean>) => Promise<void>;
};

function stats(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

function typedId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) throw new Error('Invalid benchmark ID');
  return value;
}

function readNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid benchmark number');
  return value;
}

const workload = { creates: 128, concurrency: 24, rounds: 3, lockLogThresholdMs: 5 };
const payload = JSON.stringify({ name: 'bench', image });

export async function benchmarkPostgres(ctx: Context) {
  const headers = { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' };
  const postgres = new URL(ctx.database);
  postgres.pathname = '/postgres';
  const sql = (dsn: string, statement: string) => ctx.pg(dsn, statement);

  async function create(core: Core, project: string, key: string) {
    const start = performance.now();
    const response = await fetch(`${core.origin}/v1/projects/${project}/apps`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: payload,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 202) throw new Error(`Benchmark create returned HTTP ${response.status}`);
    const receipt = asRecord(await response.json());
    const latency = performance.now() - start;
    return {
      app: typedId(asRecord(receipt.app).value),
      operation: typedId(asRecord(receipt.operation).value),
      latency,
    };
  }

  const results = [];
  for (let round = 1; round <= workload.rounds; round++) {
    // Alternate order to reduce bias from warming the host and database.
    for (const count of (round % 2 ? [1, 2] : [2, 1])) {
      const label = `load_${round}_${count}`;
      const database = new URL(ctx.database);
      const fixture = new URL(ctx.fixture);
      database.pathname = `/${label}`;
      fixture.pathname = `/${label}_fixture`;
      database.searchParams.set('application_name', label);
      sql(postgres.toString(), `CREATE DATABASE ${label}`);
      sql(postgres.toString(), `CREATE DATABASE ${label}_fixture`);
      const project = typedId(ctx.bootstrap(database.toString()));
      const cores: Core[] = [];
      try {
        for (let index = 0; index < count; index++) cores.push(await ctx.launchCore(database.toString(), fixture.toString()));
        for (const core of cores) {
          const warmed = await fetch(`${core.origin}/v1/projects/${project}/apps/1`, { headers });
          if (warmed.status !== 404) throw new Error(`Warm-up returned HTTP ${warmed.status}`);
          await warmed.body?.cancel();
        }
        let next = 0;
        const latencies: number[] = [];
        const started = performance.now();
        await Promise.all(Array.from({ length: workload.concurrency }, async () => {
          while (next < workload.creates) {
            const index = next++;
            const core = cores[index % count];
            if (!core) throw new Error('Core missing');
            latencies.push((await create(core, project, `load-${index}`)).latency);
          }
        }));
        const acceptanceMs = performance.now() - started;
        await ctx.until(`benchmark ${label} to complete`, () =>
          sql(database.toString(), `SELECT count(*) FROM operations WHERE project=${project} AND state=3`) === String(workload.creates));
        const elapsedMs = performance.now() - started;
        const rows: unknown = JSON.parse(sql(database.toString(), `
          SELECT json_agg(json_build_object(
            'queue_ms', claimed-accepted, 'completion_ms', finished-accepted,
            'worker_ms', finished-claimed
          )) FROM (
            SELECT min(event_id >> 22) FILTER (WHERE state=1) AS accepted,
                   min(event_id >> 22) FILTER (WHERE state=2) AS claimed,
                   max(event_id >> 22) FILTER (WHERE state=3) AS finished
              FROM outbox WHERE project=${project} GROUP BY operation
          ) spans`));
        if (!Array.isArray(rows) || rows.length !== workload.creates) throw new Error('Missing benchmark operation spans');
        const spans = rows.map(asRecord);
        const queue = spans.map(item => readNumber(item.queue_ms));
        const completion = spans.map(item => readNumber(item.completion_ms));
        const worker = spans.map(item => readNumber(item.worker_ms));
        const logs = Bun.spawnSync(['docker', 'logs', ctx.postgres]);
        if (logs.exitCode !== 0) throw new Error('Cannot read disposable PostgreSQL logs');
        const lockMs = [...logs.stderr.toString().matchAll(new RegExp(`\\b${label} LOG:.*acquired .* after ([\\d.]+) ms`, 'g'))]
          .map(match => Number(match[1]));
        if (sql(fixture.toString(), 'SELECT count(*) FROM fixture_allocations WHERE NOT deleted') !== String(workload.creates)) {
          throw new Error('Benchmark provider did not produce exactly one allocation per order');
        }
        results.push({
          round, cores: count, httpMs: stats(latencies), queueMs: stats(queue), completionMs: stats(completion),
          workerMs: stats(worker), postgresLockWaitMs: stats(lockMs),
          acceptsPerSecond: workload.creates * 1_000 / acceptanceMs,
          completesPerSecond: workload.creates * 1_000 / elapsedMs,
        });
        console.log(`benchmark: round=${round} cores=${count} accepted=${latencies.length} completed=${spans.length}`);
      } finally {
        await Promise.all(cores.map(core => core.stop()));
      }
    }
  }

  // Hold the provider table while Core takes a real lease. This makes the restart deterministic.
  const core = await ctx.launchCore(ctx.database, ctx.fixture);
  const blocker = Bun.spawn(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', ctx.fixture, '-c',
    'BEGIN; LOCK TABLE fixture_allocations IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(30);'],
  { env: { ...process.env, PGAPPNAME: 'load-fixture-blocker' }, stdout: 'ignore', stderr: 'ignore' });
  let restarted: Core | undefined;
  try {
    await ctx.until('provider blocker', () => sql(ctx.fixture,
      "SELECT count(*) FROM pg_locks WHERE relation='fixture_allocations'::regclass AND mode='AccessExclusiveLock' AND granted") === '1');
    const project = typedId(ctx.project);
    const requests = Array.from({ length: 8 }, (_, index) => `restart-${index}`);
    const receipts = await Promise.all(requests.map(key => create(core, project, key)));
    await ctx.until('Core running lease', () =>
      sql(ctx.database, `SELECT count(*) FROM operations WHERE project=${project} AND state=2`) === '1');
    await core.stop('SIGKILL');
    // Close the backend itself so PostgreSQL releases the lock even while pg_sleep is running.
    if (sql(ctx.fixture, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname=current_database() AND application_name='load-fixture-blocker'`) !== 't') {
      throw new Error('Could not release the benchmark provider blocker');
    }
    await blocker.exited;
    restarted = await ctx.launchCore(ctx.database, ctx.fixture);
    const live = restarted;
    const replay = await Promise.all(requests.map(key => create(live, project, key)));
    if (replay.some((receipt, index) => receipt.app !== receipts[index]?.app
        || receipt.operation !== receipts[index]?.operation)) throw new Error('Retry after restart changed IDs');
    await ctx.until('accepted work to recover after Core restart', () =>
      sql(ctx.database, `SELECT count(*) FROM operations WHERE project=${project} AND state=3`) === '8');
    const durableCounts = sql(ctx.database, `SELECT reserved,(SELECT count(*) FROM operations WHERE project=${project})
      FROM projects WHERE id=${project}`);
    if (durableCounts !== '8|8'
        || sql(ctx.fixture, 'SELECT count(*) FROM fixture_allocations WHERE NOT deleted') !== '8') {
      throw new Error('Restart changed quota, order or allocation counts');
    }
    writeFileSync('target/postgres-load.json', JSON.stringify({
      environment: { platform: platform(), architecture: arch(), kernel: release(), cpu: cpus()[0]?.model, postgres: '18.6', build: 'debug', provider: 'native fixture' },
      workload, results, restart: { accepted: 8, distinctAllocations: 8, reserved: 8, replayPreservedIds: true },
    }, null, 2) + '\n');
    console.log('benchmark: restart and replay verified. Results in target/postgres-load.json');
  } finally {
    blocker.kill();
    await blocker.exited;
    await core.stop();
    await restarted?.stop();
  }
}
