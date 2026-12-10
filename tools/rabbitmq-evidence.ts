import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFileRegistry, fromBinary, toJson } from '@bufbuild/protobuf';
import { FileDescriptorSetSchema } from '@bufbuild/protobuf/wkt';
import { asRecord } from '../tests/client';

type Fixture = {
  dir: string;
  server: string;
  project: string;
  token: string;
  publicOrigin: string;
  ca: string;
  adminDsn: string;
  settings: Record<string, string>;
  run(this: void, command: string[], settings?: Record<string, string>): string;
  launch(this: void, command: string[], settings: Record<string, string>): Promise<unknown>;
  port(this: void): Promise<number>;
  until(this: void, label: string, predicate: () => boolean | Promise<boolean>): Promise<void>;
};

export async function testRabbitMq(ctx: Fixture) {
  const { dir, server, project, adminDsn, run, launch, port, until } = ctx;
  const sql = (statement: string) => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
  const [amqpPort, managementPort] = await Promise.all([port(), port()]);
  const name = `spitzli-rabbit-fixture-${randomBytes(6).toString('hex')}`;
  const queue = 'spitzli-plugin-events';
  const password = randomBytes(32).toString('hex');
  const dbPassword = randomBytes(32).toString('hex');
  sql(`CREATE ROLE spitzli_event_relay NOLOGIN;
       CREATE ROLE sandbox_event_relay LOGIN PASSWORD '${dbPassword}' IN ROLE spitzli_event_relay;
       GRANT USAGE ON SCHEMA public TO spitzli_event_relay;
       GRANT SELECT ON cloud_schema TO spitzli_event_relay;
       GRANT SELECT, DELETE ON plugin_event_outbox TO spitzli_event_relay;
       GRANT UPDATE (attempt, available_at) ON plugin_event_outbox TO spitzli_event_relay`);
  const dsn = new URL(adminDsn);
  dsn.username = 'sandbox_event_relay';
  dsn.password = dbPassword;
  assert.equal(sql(`SELECT has_table_privilege('spitzli_event_relay', 'apps', 'SELECT'),
    has_table_privilege('spitzli_api', 'plugin_event_outbox', 'SELECT'),
    has_column_privilege('spitzli_event_relay', 'plugin_event_outbox', 'project', 'UPDATE')`), 'f|f|f');
  const workerDsn = ctx.settings.CLOUD_WORKER_DSN;
  assert(workerDsn);
  const fabricated = Bun.spawnSync(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', workerDsn, '-c',
    'INSERT INTO plugin_event_outbox (operation, project, app) VALUES (1, 1, 1)'], { stderr: 'pipe' });
  assert.notEqual(fabricated.exitCode, 0);
  assert.match(fabricated.stderr.toString(), /row-level security policy/);
  const config = resolve(dir, 'events.yml');
  writeFileSync(config, JSON.stringify({
    plugin_events: true,
    event_queue: { backend: 'rabbitmq', queue, uri_file: 'rabbit-uri' },
  }), { mode: 0o600 });
  writeFileSync(resolve(dir, 'rabbit-uri'), `amqp://events:${password}@127.0.0.1:${amqpPort}/%2f`, { mode: 0o600 });
  let started = false;
  try {
    run([server, '--config', config, 'config-import'], { CLOUD_CONFIG_DSN: adminDsn });
    await launch([server, '--config', config, 'plugin-event-relay'], { CLOUD_EVENT_RELAY_DSN: dsn.href });
    await launch([server], ctx.settings);
    const origin = ctx.publicOrigin;
    const tls = { ca: ctx.ca };
    await until('Core with event capture', async () => (await fetch(origin + '/healthz', { tls })).ok);
    const app = await fetch(`${origin}/v1/projects/${project}/apps`, {
      method: 'POST', tls,
      headers: { authorization: `Bearer ${ctx.token}`, 'idempotency-key': 'rabbit-fixture-app', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'broker-outage', image: `registry.example/test@sha256:${'a'.repeat(64)}` }),
    });
    assert.equal(app.status, 202);
    const receipt = asRecord(await app.json());
    const operation = asRecord(receipt.operation).value;
    const appId = asRecord(receipt.app).value;
    assert(typeof operation === 'string' && /^[1-9][0-9]+$/.test(operation));
    assert(typeof appId === 'string' && /^[1-9][0-9]+$/.test(appId));
    await until('outbox retry during broker outage', () =>
      sql(`SELECT count(*) FROM plugin_event_outbox WHERE operation=${operation} AND attempt>=1`) === '1');
    assert.equal(sql(`SELECT state FROM operations WHERE id=${operation}`), '3');

    run(['docker', 'run', '--detach', '--rm', '--name', name,
      '-p', `127.0.0.1:${amqpPort}:5672`, '-p', `127.0.0.1:${managementPort}:15672`,
      '-e', 'RABBITMQ_DEFAULT_USER', '-e', 'RABBITMQ_DEFAULT_PASS', 'rabbitmq@sha256:b768d2e09a809b48458d6c3c32fc2894643a6bfafd76264c120373eff0ee6532'],
    { RABBITMQ_DEFAULT_USER: 'events', RABBITMQ_DEFAULT_PASS: password });
    started = true;
    const management = `http://127.0.0.1:${managementPort}/api/queues/%2F/${queue}`;
    const headers = { authorization: 'Basic ' + Buffer.from(`events:${password}`).toString('base64') };
    await until('RabbitMQ publisher confirmation', async () => {
      const response = await fetch(management, { headers });
      return response.ok && asRecord(await response.json()).type === 'quorum' &&
        sql(`SELECT count(*) FROM plugin_event_outbox WHERE operation=${operation}`) === '0';
    });
    const pulled = await fetch(management + '/get', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ count: 2, ackmode: 'ack_requeue_false', encoding: 'base64' }),
    });
    assert.equal(pulled.status, 200);
    const messages: unknown = await pulled.json();
    assert(Array.isArray(messages) && messages.length === 1);
    const message = asRecord(messages[0]);
    assert.equal(asRecord(message.properties).message_id, operation);
    assert(typeof message.payload === 'string');

    const descriptors = resolve(dir, 'rabbit-event-fixture.bin');
    run(['node_modules/.bin/buf', 'build', '--path', 'contracts/spitzli/provider/queue/v1',
      '--path', 'contracts/spitzli/plugin/events/v1', '--as-file-descriptor-set', '-o', descriptors]);
    const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, await Bun.file(descriptors).bytes()));
    const envelopeSchema = registry.getMessage('spitzli.provider.queue.v1.QueueMessage');
    const eventSchema = registry.getMessage('spitzli.plugin.events.v1.Event');
    const provisionSchema = registry.getMessage('spitzli.plugin.events.v1.AppProvisioned');
    assert(envelopeSchema && eventSchema && provisionSchema);
    const envelope = asRecord(fromBinary(envelopeSchema, Buffer.from(message.payload, 'base64')));
    assert.equal(envelope.messageId, operation);
    assert.equal(envelope.topic, 'spitzli.plugin.events.v1.AppProvisioned');
    assert(envelope.payload instanceof Uint8Array);
    const event = asRecord(toJson(eventSchema, fromBinary(eventSchema, envelope.payload), { registry }));
    assert.equal(event.eventId, operation);
    assert.equal(asRecord(event.scope).projectId, project);
    assert.equal(asRecord(event.payload).appId, appId);
    assert.equal(asRecord(event.payload).operationId, operation);

    const update = await fetch(`${origin}/v1/projects/${project}/apps/${appId}`, {
      method: 'PUT', tls,
      headers: { authorization: `Bearer ${ctx.token}`, 'idempotency-key': 'rabbit-fixture-update',
        'if-match': '"1"', 'content-type': 'application/json' },
      body: JSON.stringify({ image: `registry.example/test@sha256:${'b'.repeat(64)}`, replicas: 1 }),
    });
    assert.equal(update.status, 202);
    const updateOperation = asRecord(asRecord(await update.json()).operation).value;
    assert(typeof updateOperation === 'string' && /^[1-9][0-9]+$/.test(updateOperation));
    await until('app update succeeded', () =>
      sql(`SELECT state FROM operations WHERE id=${updateOperation}`) === '3');
    assert.equal(sql(`SELECT count(*) FROM plugin_event_outbox WHERE operation=${updateOperation}`), '0');
    // Simulate the same committed update after a failed first operation. The
    // policy must recognize it as provisioning even though generation is 2.
    assert.equal(sql(`BEGIN; UPDATE operations SET state=4 WHERE id=${operation};
      SET LOCAL ROLE spitzli_worker;
      SELECT public.should_emit_app_provisioned(${project},${updateOperation},${appId}); ROLLBACK`), 't');
    const extra = await fetch(management + '/get', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ count: 2, ackmode: 'ack_requeue_false', encoding: 'base64' }),
    });
    assert.equal(extra.status, 200);
    assert.deepEqual(await extra.json(), []);
  } finally {
    if (started) run(['docker', 'stop', '-t', '3', name]);
  }
}

export async function testDatabaseQueue(ctx: Fixture) {
  const { dir, server, project, adminDsn, run, launch, until } = ctx;
  const sql = (statement: string) => run(['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-c', statement]);
  const password = randomBytes(32).toString('hex');
  sql(`CREATE ROLE spitzli_event_relay NOLOGIN;
    CREATE ROLE spitzli_queue_consumer NOLOGIN;
    CREATE ROLE sandbox_event_relay LOGIN PASSWORD '${password}' IN ROLE spitzli_event_relay;`);
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-f', 'providers/postgres/plugin-queue-grants.sql']);
  const dsn = new URL(adminDsn);
  dsn.username = 'sandbox_event_relay';
  dsn.password = password;
  const config = resolve(dir, 'database-events.yml');
  writeFileSync(config, JSON.stringify({ plugin_events: true }), { mode: 0o600 });
  const memory = resolve(dir, 'memory-events.yml');
  writeFileSync(memory, JSON.stringify({ event_queue: { backend: 'memory', capacity: 16 } }));
  const rejected = Bun.spawnSync([server, '--config', memory, 'plugin-event-relay'], {
    env: { ...process.env, CLOUD_EVENT_RELAY_DSN: dsn.href }, stderr: 'pipe',
  });
  assert.notEqual(rejected.exitCode, 0);
  assert.match(rejected.stderr.toString(), /requires durable delivery/);
  run([server, '--config', config, 'config-import'], { CLOUD_CONFIG_DSN: adminDsn });
  await launch([server, '--config', config, 'plugin-event-relay'], { CLOUD_EVENT_RELAY_DSN: dsn.href });
  await launch([server], ctx.settings);
  const tls = { ca: ctx.ca };
  await until('Core database queue', async () => (await fetch(ctx.publicOrigin + '/healthz', { tls })).ok);
  const response = await fetch(`${ctx.publicOrigin}/v1/projects/${project}/apps`, {
    method: 'POST', tls,
    headers: { authorization: `Bearer ${ctx.token}`, 'idempotency-key': 'db-queue-app', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'database-event', image: `registry.example/test@sha256:${'a'.repeat(64)}` }),
  });
  assert.equal(response.status, 202);
  const receipt = asRecord(await response.json());
  const operation = asRecord(receipt.operation).value;
  assert(typeof operation === 'string' && /^[1-9][0-9]+$/.test(operation));
  await until('durable database queue handoff', () =>
    sql(`SELECT count(*) FROM plugin_queue_messages WHERE message_id='${operation}' AND payload IS NOT NULL`) === '1' &&
    sql(`SELECT count(*) FROM plugin_event_outbox WHERE operation=${operation}`) === '0');
  assert.equal(sql(`SELECT topic FROM plugin_queue_messages WHERE message_id='${operation}'`), 'spitzli.plugin.events.v1.AppProvisioned');
  assert.equal(sql(`SELECT has_table_privilege('spitzli_api','plugin_queue_messages','SELECT')`), 'f');
}
