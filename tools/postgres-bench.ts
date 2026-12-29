import { writeFileSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { asRecord, image } from '../tests/client';

type Process = { stop: (signal?: 'SIGKILL') => Promise<void> };
type Core = Process & { origin: string };
type Worker = Process & { waitForDrain: () => Promise<void>; readLog: () => Promise<string> };
type Context = {
  postgres: string;
  database: string;
  fixture: string;
  project: string;
  token: string;
  sustainedLanes?: number;
  pg: (dsn: string, sql: string) => string;
  launchCore: (dsn: string, fixture: string) => Promise<Core>;
  launchWorker?: (dsn: string, fixture: string, lanes: number) => Promise<Worker>;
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

function clientAddress(project: string): string {
  const id = BigInt(project);
  return `10.${[16n, 8n, 0n].map(shift => (id >> shift) & 255n).join('.')}`;
}

const payload = JSON.stringify({ name: 'bench', image });
const maylilyEpochMs = Date.UTC(2026, 0, 1);

export async function benchmarkPostgres(ctx: Context) {
  const launchWorker = ctx.launchWorker;
  const workload = { creates: 128, concurrency: 24, rounds: 3, lockLogThresholdMs: 5, projects: launchWorker ? 8 : 1 };
  const headers = { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' };
  const postgres = new URL(ctx.database);
  postgres.pathname = '/postgres';
  const sql = (dsn: string, statement: string) => ctx.pg(dsn, statement);

  async function create(core: Core, project: string, key: string) {
    const start = performance.now();
    const response = await fetch(`${core.origin}/v1/projects/${project}/apps`, {
      // One client address per project keeps the load below Core's per-client rate limit.
      method: 'POST', headers: { ...headers, 'idempotency-key': key, 'x-real-ip': clientAddress(project) }, body: payload,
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

  if (ctx.sustainedLanes !== undefined) {
    if (!launchWorker) throw new Error('Sustained load requires a standalone worker');
    const workerLanes = ctx.sustainedLanes;
    const rates = [20, 45, 65];
    const seconds = 24;
    const windowSeconds = 8;
    const projectCount = 8;
    const results = [];
    for (const rate of rates) {
      const label = `sustained_${rate}`;
      const database = new URL(ctx.database);
      const fixture = new URL(ctx.fixture);
      database.pathname = `/${label}`;
      fixture.pathname = `/${label}_fixture`;
      database.searchParams.set('application_name', label);
      sql(postgres.toString(), `CREATE DATABASE ${label}`);
      sql(postgres.toString(), `CREATE DATABASE ${label}_fixture`);
      const projects = Array.from({ length: projectCount }, () => typedId(ctx.bootstrap(database.toString())));
      const core = await ctx.launchCore(database.toString(), fixture.toString());
      let worker: Worker | undefined;
      try {
        const warm = await fetch(`${core.origin}/v1/projects/${projects[0]}/apps/1`, { headers });
        if (warm.status !== 404) throw new Error(`Warm-up returned HTTP ${warm.status}`);
        await warm.body?.cancel();
        worker = await launchWorker(database.toString(), fixture.toString(), workerLanes);
        const requests: Promise<Awaited<ReturnType<typeof create>> | null>[] = [];
        const errors: string[] = [];
        const dispatchLag: number[] = [];
        const startedAt = Date.now() - maylilyEpochMs;
        const started = performance.now();
        const total = rate * seconds;
        for (let index = 0; index < total; index++) {
          const due = started + index * 1_000 / rate;
          const wait = due - performance.now();
          if (wait > 0) await Bun.sleep(wait);
          dispatchLag.push(Math.max(0, performance.now() - due));
          const project = projects[index % projects.length];
          if (!project) throw new Error('Benchmark project missing');
          requests.push(create(core, project, `${label}-${index}`).catch((error: unknown) => {
            errors.push(String(error));
            return null;
          }));
        }
        const receipts = (await Promise.all(requests)).filter(receipt => receipt !== null);
        if (errors.length) throw new Error(`Rate ${rate}: ${errors.length} failed requests. First error: ${errors[0]}`);
        await ctx.until(`sustained ${rate} to drain`, () =>
          sql(database.toString(), 'SELECT count(*) FROM operations WHERE state=3') === String(total));
        if (sql(fixture.toString(), 'SELECT count(*) FROM fixture_allocations WHERE NOT deleted') !== String(total)) {
          throw new Error('Sustained benchmark allocation count differs from accepted requests');
        }
        const events: unknown = JSON.parse(sql(database.toString(), `
          SELECT json_agg(json_build_object(
            'project', project::text, 'accepted', accepted, 'claimed', claimed, 'finished', finished
          )) FROM (
            SELECT project, min(event_id >> 22) FILTER (WHERE state=1) AS accepted,
                   min(event_id >> 22) FILTER (WHERE state=2) AS claimed,
                   max(event_id >> 22) FILTER (WHERE state=3) AS finished
              FROM outbox GROUP BY project, operation HAVING count(*)=3
          ) spans`));
        if (!Array.isArray(events) || events.length !== total) throw new Error('Missing sustained operation events or unexpected retries');
        const spans = events.map(value => {
          const span = asRecord(value);
          return {
            project: typedId(span.project), accepted: readNumber(span.accepted),
            claimed: readNumber(span.claimed), finished: readNumber(span.finished),
          };
        });
        const providerCalls = new Map([...((await worker.readLog()).matchAll(/provisioning provider call finished operation_id=(\d+) attempt=1 elapsed_us=(\d+)/g))]
          .map(match => [match[1], Number(match[2]) / 1_000]));
        if (providerCalls.size !== total || receipts.some(receipt => !providerCalls.has(receipt.operation))) {
          throw new Error(`Missing timed provider calls at ${rate}/s: ${providerCalls.size}/${total}`);
        }
        const windows = Array.from({ length: seconds / windowSeconds }, (_, index) => {
          const start = startedAt + index * windowSeconds * 1_000;
          const end = start + windowSeconds * 1_000;
          const within = (value: number) => value >= start && value < end;
          return {
            endSeconds: (index + 1) * windowSeconds,
            accepted: spans.filter(span => within(span.accepted)).length,
            completed: spans.filter(span => within(span.finished)).length,
            queuedAtEnd: spans.filter(span => span.accepted < end && span.claimed >= end).length,
            inFlightAtEnd: spans.filter(span => span.claimed < end && span.finished >= end).length,
          };
        });
        const locks = Bun.spawnSync(['docker', 'logs', ctx.postgres]);
        if (locks.exitCode !== 0) throw new Error('Cannot read disposable PostgreSQL logs');
        const lockWaits = lockWaitsByStatement(locks.stderr.toString(), label);
        const postgresDeadlocks = Number(sql(database.toString(), 'SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()'));
        const worstProjectQueueP95Ms = Math.max(...projects.map(project =>
          stats(spans.filter(span => span.project === project).map(span => span.claimed - span.accepted)).p95 ?? 0));
        results.push({
          rate, total, windows, httpMs: stats(receipts.map(receipt => receipt.latency)), dispatchLagMs: stats(dispatchLag),
          queueMs: stats(spans.map(span => span.claimed - span.accepted)), worstProjectQueueP95Ms,
          providerMs: stats([...providerCalls.values()]), completionMs: stats(spans.map(span => span.finished - span.accepted)),
          postgresDeadlocks, lockWaits,
        });
        console.log(`sustained lanes=${workerLanes} rate=${rate}/s completed=${total} queue=${windows.map(window => window.queuedAtEnd).join(',')}`);
      } finally {
        await Promise.all([core.stop(), worker?.stop()]);
      }
    }
    const output = workerLanes === 1 ? 'target/postgres-sustained.json' : `target/postgres-sustained-${workerLanes}.json`;
    writeFileSync(output, JSON.stringify({
      postgres: '19.0', provider: 'native fixture', build: 'release',
      workerLanes, projectCount, seconds, windowSeconds, lockLogThresholdMs: 5, results,
    }, null, 2) + '\n');
    console.log(`Sustained results in ${output}`);
    return;
  }

  const results = [];
  for (let round = 1; round <= workload.rounds; round++) {
    // Alternate order to reduce bias from warming the host and database.
    const counts = launchWorker ? [1, 2, 4] : [1, 2];
    for (const count of [...counts.slice(round - 1), ...counts.slice(0, round - 1)]) {
      const label = `load_${round}_${count}`;
      const database = new URL(ctx.database);
      const fixture = new URL(ctx.fixture);
      database.pathname = `/${label}`;
      fixture.pathname = `/${label}_fixture`;
      database.searchParams.set('application_name', label);
      sql(postgres.toString(), `CREATE DATABASE ${label}`);
      sql(postgres.toString(), `CREATE DATABASE ${label}_fixture`);
      const projects = Array.from({ length: workload.projects }, () => typedId(ctx.bootstrap(database.toString())));
      const cores: Core[] = [];
      let workerProcess: Worker | undefined;
      try {
        for (let index = 0; index < (launchWorker ? 1 : count); index++) {
          cores.push(await ctx.launchCore(database.toString(), fixture.toString()));
        }
        for (const core of cores) {
          const warmed = await fetch(`${core.origin}/v1/projects/${projects[0]}/apps/1`, { headers });
          if (warmed.status !== 404) throw new Error(`Warm-up returned HTTP ${warmed.status}`);
          await warmed.body?.cancel();
        }
        workerProcess = await launchWorker?.(database.toString(), fixture.toString(), count);
        let next = 0;
        const latencies: number[] = [];
        const started = performance.now();
        await Promise.all(Array.from({ length: workload.concurrency }, async () => {
          while (next < workload.creates) {
            const index = next++;
            const core = cores[index % cores.length];
            const project = projects[index % projects.length];
            if (!core || !project) throw new Error('Benchmark Core or project missing');
            latencies.push((await create(core, project, `load-${index}`)).latency);
          }
        }));
        const acceptanceMs = performance.now() - started;
        await ctx.until(`benchmark ${label} to complete`, () =>
          sql(database.toString(), 'SELECT count(*) FROM operations WHERE state=3') === String(workload.creates));
        const elapsedMs = performance.now() - started;
        const rows: unknown = JSON.parse(sql(database.toString(), `
          SELECT json_agg(json_build_object(
            'project', project::text, 'queue_ms', claimed-accepted, 'completion_ms', finished-accepted,
            'worker_ms', finished-claimed
          )) FROM (
            SELECT project, min(event_id >> 22) FILTER (WHERE state=1) AS accepted,
                   min(event_id >> 22) FILTER (WHERE state=2) AS claimed,
                   max(event_id >> 22) FILTER (WHERE state=3) AS finished
              FROM outbox GROUP BY project, operation
          ) spans`));
        if (!Array.isArray(rows) || rows.length !== workload.creates) throw new Error('Missing benchmark operation spans');
        const spans = rows.map(asRecord);
        const queue = spans.map(item => readNumber(item.queue_ms));
        const completion = spans.map(item => readNumber(item.completion_ms));
        const worker = spans.map(item => readNumber(item.worker_ms));
        const projectQueueP95Ms = projects.map(project => {
          const samples = spans.filter(item => item.project === project);
          if (samples.length !== workload.creates / workload.projects) throw new Error('Missing project operations');
          return stats(samples.map(item => readNumber(item.queue_ms))).p95;
        });
        const logs = Bun.spawnSync(['docker', 'logs', ctx.postgres]);
        if (logs.exitCode !== 0) throw new Error('Cannot read disposable PostgreSQL logs');
        const lockMs = [...logs.stderr.toString().matchAll(new RegExp(`\\b${label} LOG:.*acquired .* after ([\\d.]+) ms`, 'g'))]
          .map(match => Number(match[1]));
        const postgresDeadlocks = Number(sql(database.toString(), 'SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()'));
        if (sql(fixture.toString(), 'SELECT count(*) FROM fixture_allocations WHERE NOT deleted') !== String(workload.creates)) {
          throw new Error('Benchmark provider did not produce exactly one allocation per order');
        }
        results.push({
          round, cores: cores.length, workerLanes: count, httpMs: stats(latencies), queueMs: stats(queue), completionMs: stats(completion),
          workerMs: stats(worker), postgresLockWaitMs: stats(lockMs), postgresDeadlocks,
          projectQueueP95Ms,
          acceptsPerSecond: workload.creates * 1_000 / acceptanceMs,
          completesPerSecond: workload.creates * 1_000 / elapsedMs,
        });
        console.log(`benchmark: round=${round} api_processes=${cores.length} worker_lanes=${count} accepted=${latencies.length} completed=${spans.length}`);
      } finally {
        await Promise.all([...cores.map(core => core.stop()), workerProcess?.stop()]);
      }
    }
  }

  // Hold the provider table while Core takes a real lease. This makes the restart deterministic.
  const core = await ctx.launchCore(ctx.database, ctx.fixture);
  const startBlocker = () => Bun.spawn(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', ctx.fixture, '-c',
    'BEGIN; LOCK TABLE fixture_allocations IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(30);'],
  { env: { ...process.env, PGAPPNAME: 'load-fixture-blocker' }, stdout: 'ignore', stderr: 'ignore' });
  let blocker = startBlocker();
  const waitForBlocker = () => ctx.until('provider blocker', () => sql(ctx.fixture,
    "SELECT count(*) FROM pg_locks WHERE relation='fixture_allocations'::regclass AND mode='AccessExclusiveLock' AND granted") === '1');
  // Terminate the backend itself so PostgreSQL releases the lock even while pg_sleep is running.
  const releaseBlocker = async () => {
    if (sql(ctx.fixture, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname=current_database() AND application_name='load-fixture-blocker'`) !== 't') {
      throw new Error('Could not release the benchmark provider blocker');
    }
    await blocker.exited;
  };
  let restartedCore: Core | undefined;
  let worker: Worker | undefined;
  try {
    worker = await launchWorker?.(ctx.database, ctx.fixture, 1);
    await waitForBlocker();
    const project = typedId(ctx.project);
    const requests = Array.from({ length: 8 }, (_, index) => `restart-${index}`);
    const receipts = await Promise.all(requests.map(key => create(core, project, key)));
    await ctx.until('Core running lease', () =>
      sql(ctx.database, `SELECT count(*) FROM operations WHERE project=${project} AND state=2`) === '1');
    await (worker ?? core).stop('SIGKILL');
    if (launchWorker) {
      const health = await fetch(`${core.origin}/healthz`);
      if (await health.text() !== 'ok') throw new Error('API stopped with the worker');
    }
    await releaseBlocker();
    if (launchWorker) {
      worker = await launchWorker(ctx.database, ctx.fixture, 1);
    } else {
      restartedCore = await ctx.launchCore(ctx.database, ctx.fixture);
    }
    const live = restartedCore ?? core;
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
    if (worker && launchWorker) {
      blocker = startBlocker();
      await waitForBlocker();
      const current = await create(core, project, 'drain-current');
      await ctx.until('in-flight operation', () => sql(ctx.database, `SELECT state FROM operations WHERE id=${current.operation}`) === '2');
      const pending = await create(core, project, 'drain-pending');
      const stopping = worker.stop();
      try {
        await worker.waitForDrain();
        await releaseBlocker();
      } finally {
        await stopping;
      }
      if (sql(ctx.database, `SELECT hits.state || '|' || pending.state FROM operations hits, operations pending
        WHERE hits.id=${current.operation} AND pending.id=${pending.operation}`) !== '3|1') {
        throw new Error('SIGTERM did not finish the in-flight job and preserve pending work');
      }
      worker = await launchWorker(ctx.database, ctx.fixture, 1);
      await ctx.until('pending work after drain', () => sql(ctx.database, `SELECT state FROM operations WHERE id=${pending.operation}`) === '3');
      console.log('benchmark: SIGTERM drained the current job and preserved pending work');
    }
    const output = launchWorker ? 'target/postgres-workers.json' : 'target/postgres-load.json';
    writeFileSync(output, JSON.stringify({
      environment: { platform: platform(), architecture: arch(), kernel: release(), cpu: cpus()[0]?.model, postgres: '19.0', build: launchWorker ? 'release' : 'debug', provider: 'native fixture' },
      workload, results, restart: { accepted: 8, distinctAllocations: 8, reserved: 8, replayPreservedIds: true, apiStayedOnline: Boolean(launchWorker) },
      ...(launchWorker ? { sigterm: { inFlightFinished: true, pendingResumed: true } } : {}),
    }, null, 2) + '\n');
    console.log(`benchmark: restart and replay verified. Results in ${output}`);
  } finally {
    blocker.kill();
    await blocker.exited;
    await core.stop();
    await restartedCore?.stop();
    await worker?.stop();
  }
}

function lockWaitsByStatement(log: string, applicationName: string) {
  const waits = { window: [] as number[], project: [] as number[], other: [] as number[] };
  const awaitingStatement = new Map<string, number>();
  const entry = new RegExp(`\\[(\\d+)\\] ${applicationName} (LOG|STATEMENT):\\s+(.*)`);
  for (const line of log.split('\n')) {
    const match = entry.exec(line);
    if (!match) continue;
    const [, pid, type, message] = match;
    if (!pid || !message) continue;
    if (type === 'LOG') {
      const duration = /\bacquired .* after ([\d.]+) ms/.exec(message);
      if (duration) awaitingStatement.set(pid, Number(duration[1]));
    } else {
      const duration = awaitingStatement.get(pid);
      if (duration === undefined) continue;
      awaitingStatement.delete(pid);
      const category = message.includes('claim_maylily_window') ? 'window'
        : message.includes('SELECT id FROM projects WHERE id=$1 FOR UPDATE') ? 'project' : 'other';
      waits[category].push(duration);
    }
  }
  return Object.fromEntries(Object.entries(waits).map(([category, values]) => [
    category, { ...stats(values), totalMs: values.reduce((sum, value) => sum + value, 0) },
  ]));
}
