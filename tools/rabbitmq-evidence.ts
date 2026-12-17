import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { create, createFileRegistry, fromBinary, toBinary, toJson } from '@bufbuild/protobuf';
import { Server, ServerCredentials, status } from '@grpc/grpc-js';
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

export async function testRabbitMq(ctx: Fixture, exchange?: string, stream = false) {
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
    event_queue: {
      backend: 'rabbitmq', queue, uri_file: 'rabbit-uri',
      ...(exchange ? { topic_exchange: { name: exchange, binding_key: 'spitzli.plugin.events.v1.#' } } : {}),
      ...(stream ? { stream: { max_age_seconds: 3600, max_length_bytes: 64 * 1024 * 1024 } } : {}),
    },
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
      return response.ok && asRecord(await response.json()).type === (stream ? 'stream' : 'quorum') &&
        sql(`SELECT count(*) FROM plugin_event_outbox WHERE operation=${operation}`) === '0';
    });
    if (!stream) {
      const pulled = await fetch(management + '/get', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ count: 2, ackmode: 'ack_requeue_false', encoding: 'base64' }),
      });
      assert.equal(pulled.status, 200);
      const messages: unknown = await pulled.json();
      assert(Array.isArray(messages) && messages.length === 1);
      const message = asRecord(messages[0]);
      assert.equal(asRecord(message.properties).message_id, operation);
      assert.equal(message.exchange, exchange ?? '');
      assert.equal(message.routing_key, exchange ? 'spitzli.plugin.events.v1.AppProvisioned' : queue);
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
    }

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
    if (stream) {
      const current = asRecord(await (await fetch(management, { headers })).json());
      const arguments_ = asRecord(current.arguments);
      assert.equal(arguments_['x-max-age'], '3600s');
      assert.equal(arguments_['x-max-length-bytes'], 64 * 1024 * 1024);
      const readerPassword = randomBytes(32).toString('hex');
      const reader = 'stream-reader';
      for (const [path, body] of [
        ['/api/users/stream-reader', { password: readerPassword, tags: '' }],
        ['/api/permissions/%2F/stream-reader', { configure: '^$', write: '^$', read: `^${queue}$` }],
      ] as const) {
        const created = await fetch(`http://127.0.0.1:${managementPort}` + path, {
          method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert(created.ok);
      }
      const readerUri = resolve(dir, 'rabbit-stream-reader-uri');
      writeFileSync(readerUri, `amqp://${reader}:${readerPassword}@127.0.0.1:${amqpPort}/%2f`, { mode: 0o600 });
      run(['cargo', 'test', '--locked', '-p', 'server', '--test', 'rabbitmq_stream', '--', '--ignored'], {
        SPITZLI_STREAM_READ_URI_FILE: readerUri, SPITZLI_STREAM_QUEUE: queue,
        SPITZLI_STREAM_OPERATION: operation, SPITZLI_STREAM_APP: appId, SPITZLI_STREAM_PROJECT: project,
      });
    } else {
      const extra = await fetch(management + '/get', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ count: 2, ackmode: 'ack_requeue_false', encoding: 'base64' }),
      });
      assert.equal(extra.status, 200);
      assert.deepEqual(await extra.json(), []);
    }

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
  assert.match(project, /^[1-9][0-9]+$/);
  const eventPassword = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const digest = 'bc'.repeat(32);
  sql(`CREATE ROLE spitzli_event_dispatcher NOLOGIN;
    CREATE ROLE sandbox_event_dispatcher LOGIN PASSWORD '${eventPassword}' IN ROLE spitzli_event_dispatcher;
    INSERT INTO plugin_event_subscriptions (project,installation,plugin_id,version,manifest_sha256)
    VALUES
      (${project},'retry','test.consumer','1.0.0',decode('${digest}','hex')),
      (${project},'reject','test.consumer','1.0.0',decode('${digest}','hex')),
      (${project},'exhaust','test.consumer','1.0.0',decode('${digest}','hex')),
      (${project},'revoked','test.consumer','1.0.0',decode('${digest}','hex')),
      (${project},'wrong-release','test.consumer','0.9.0',decode('${digest}','hex')),
      (1,'other-project','test.consumer','1.0.0',decode('${digest}','hex'))`);
  run(['psql', '-Xq', '-v', 'ON_ERROR_STOP=1', adminDsn, '-f', 'providers/postgres/plugin-event-dispatcher-grants.sql']);
  const dispatcherDsn = new URL(adminDsn);
  dispatcherDsn.username = 'sandbox_event_dispatcher';
  dispatcherDsn.password = eventPassword;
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

  assert.equal(sql(`SELECT count(*) FROM plugin_event_deliveries WHERE operation=${operation}`), '5');
  sql(`UPDATE plugin_event_subscriptions SET revoked_at=clock_timestamp() WHERE installation='revoked';
       UPDATE plugin_event_deliveries SET attempt=7
       WHERE subscription=(SELECT id FROM plugin_event_subscriptions WHERE installation='exhaust')`);
  assert.equal(sql(`SELECT has_table_privilege('spitzli_api','plugin_event_deliveries','SELECT'),
    has_table_privilege('spitzli_worker','plugin_event_subscriptions','SELECT'),
    has_column_privilege('spitzli_event_dispatcher','plugin_event_subscriptions','revoked_at','UPDATE')`), 'f|f|f');

  const descriptors = resolve(dir, 'subscriber-descriptors.bin');
  run(['node_modules/.bin/buf', 'build', '--path', 'contracts/spitzli/plugin/events/v1',
    '--as-file-descriptor-set', '-o', descriptors]);
  const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, await Bun.file(descriptors).bytes()));
  const request = registry.getMessage('spitzli.plugin.events.v1.DeliverEventRequest');
  const reply = registry.getMessage('spitzli.plugin.events.v1.DeliveryReceipt');
  assert(request && reply);
  const grpc = new Server();
  const calls = new Map<string, { id: string; attempts: number[] }>();
  const faults: unknown[] = [];
  grpc.addService({
    deliver: {
      path: '/spitzli.plugin.events.v1.EventConsumer/Deliver',
      requestStream: false, responseStream: false,
      requestSerialize: (bytes: Buffer) => Buffer.from(bytes),
      requestDeserialize: bytes => bytes,
      responseSerialize: (bytes: Buffer) => Buffer.from(bytes),
      responseDeserialize: bytes => bytes,
    },
  }, {
    deliver: (call: import('@grpc/grpc-js').ServerUnaryCall<Buffer, Buffer>,
      callback: import('@grpc/grpc-js').sendUnaryData<Buffer>) => {
      try {
        assert.deepEqual(call.metadata.get('authorization'), [`Bearer ${token}`]);
        const data = asRecord(toJson(request, fromBinary(request, call.request), { registry }));
        const installation = data.installationId;
        assert(installation === 'retry' || installation === 'reject' || installation === 'exhaust');
        const event = asRecord(data.event);
        assert.equal(event.eventId, operation);
        assert.equal(asRecord(event.scope).projectId, project);
        assert.equal(asRecord(data.release).version, '1.0.0');
        assert.equal(asRecord(data.release).manifestSha256, Buffer.from(digest, 'hex').toString('base64'));
        assert.equal(typeof data.deliveryId, 'string');
        assert.equal(typeof data.attempt, 'number');
        const seen = calls.get(installation) ?? { id: data.deliveryId as string, attempts: [] };
        assert.equal(seen.id, data.deliveryId);
        seen.attempts.push(data.attempt as number);
        calls.set(installation, seen);
        if (installation === 'retry' && data.attempt === 1) {
          callback({ code: status.UNAVAILABLE, details: 'Temporary outage' });
          return;
        }
        const disposition = installation === 'reject' ? 3 : installation === 'exhaust' ? 2 : 1;
        callback(null, Buffer.from(toBinary(reply, create(reply, { disposition }))));
      } catch (error) {
        faults.push(error);
        callback({ code: status.INTERNAL, details: 'Fixture assertion failed' });
      }
    },
  });
  const listener = await new Promise<number>((resolvePort, reject) => {
    grpc.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(),
      (error, port) => error ? reject(error) : resolvePort(port));
  });
  try {
    writeFileSync(resolve(dir, 'subscriber-token'), token, { mode: 0o600 });
    const dispatch = resolve(dir, 'dispatch.yml');
    const event_consumers = Object.fromEntries(
      ['retry', 'reject', 'exhaust', 'revoked', 'wrong-release', 'other-project'].map(name => [name, {
        endpoint: `http://127.0.0.1:${listener}`,
        plugin_id: 'test.consumer', version: '1.0.0', manifest_sha256: digest, token_file: 'subscriber-token',
      }]),
    );
    writeFileSync(dispatch, JSON.stringify({ event_consumers }));
    const spawn = () => launch([server, '--config', dispatch, 'plugin-event-dispatcher'],
      { CLOUD_EVENT_DISPATCHER_DSN: dispatcherDsn.href });
    await Promise.all([spawn(), spawn()]);
    await until('per-subscriber delivery outcomes', () =>
      sql(`SELECT string_agg(state,',' ORDER BY installation)
           FROM plugin_event_deliveries d JOIN plugin_event_subscriptions s ON s.id=d.subscription
           WHERE operation=${operation}`) === 'exhausted,rejected,acknowledged,revoked,pending');
    assert.deepEqual(faults, []);
    assert.deepEqual(calls.get('retry')?.attempts, [1, 2]);
    assert.deepEqual(calls.get('reject')?.attempts, [1]);
    assert.deepEqual(calls.get('exhaust')?.attempts, [8]);
    assert.equal(calls.size, 3);
    process.stdout.write('sandbox: fanout, two dispatcher replicas, safe retry, rejection, exhaustion, revoked/scope/release denial passed\n');
  } finally {
    grpc.forceShutdown();
  }
}
