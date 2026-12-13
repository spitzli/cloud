import { createHash, timingSafeEqual } from 'node:crypto';
import { open } from 'node:fs/promises';
import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';

export type RelayConfig = {
  host: string; port: number; localFixture?: boolean;
  apiOrigin: string; caller: string; sender: string; username: string;
  apiTokenFile: string; passwordFile: string;
  unix?: string;
  tls?: { certificateFile: string; keyFile: string };
};

const size = 72 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest();
const failure = (message: string, responseCode: number) => Object.assign(new Error(message), { responseCode });

async function secret(path: string) {
  const handle = await open(path, 'r');
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0 || metadata.size > 1024) {
      throw new Error('Invalid relay secret file');
    }
    const value = (await handle.readFile('utf8')).trimEnd();
    if (!/^[\x21-\x7e]{32,1024}$/.test(value)) throw new Error('Invalid relay secret');
    return value;
  } finally { await handle.close(); }
}

export async function startMailRelay(config: RelayConfig) {
  const api = new URL(config.apiOrigin);
  if ((api.protocol !== 'https:' && !(api.protocol === 'http:' && api.hostname === '127.0.0.1')) ||
      api.href !== api.origin + '/' || !/^[a-z][a-z0-9_-]{0,62}$/.test(config.caller) ||
      (!config.tls && !(config.localFixture && config.host === '127.0.0.1'))) {
    throw new Error('Invalid private SMTP ingress configuration');
  }
  await Promise.all([secret(config.apiTokenFile), secret(config.passwordFile)]);
  const route = new URL(`/internal/v1/mail/${config.caller}/messages`,api);
  const bytes = config.tls ? {
    cert: await Bun.file(config.tls.certificateFile).arrayBuffer(),
    key: await Bun.file(config.tls.keyFile).arrayBuffer(),
  } : null;
  const server = new SMTPServer({
    ...(bytes ? { cert: Buffer.from(bytes.cert), key: Buffer.from(bytes.key) } : {}),
    authMethods: ['PLAIN', 'LOGIN'], authOptional: false,
    allowInsecureAuth: !!config.localFixture && !bytes,
    disabledCommands: bytes ? [] : ['STARTTLS'], hideSTARTTLS: !bytes,
    size, socketTimeout: 30_000, maxClients: 16, disableReverseLookup: true,
    onAuth(auth, session, callback) {
      if ((!session.secure && !(config.localFixture && !bytes)) || auth.username !== config.username) {
        callback(failure('Authentication rejected', 535)); return;
      }
      void secret(config.passwordFile).then(expected => {
        if (!timingSafeEqual(digest(auth.password ?? ''), digest(expected))) callback(failure('Authentication rejected', 535));
        else callback(null, { user: config.username });
      }, () => callback(failure('Authentication unavailable', 454)));
    },
    onMailFrom(address, session, callback) {
      if (session.user !== config.username || address.address.toLowerCase() !== config.sender.toLowerCase()) {
        callback(failure('Sender rejected', 550)); return;
      }
      callback();
    },
    onRcptTo(_address, session, callback) {
      if (session.envelope.rcptTo.length > 0) { callback(failure('One recipient is supported per message', 452)); return; }
      callback();
    },
    onData(stream, session, callback) {
      let total = 0;
      const buffers: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => { total += chunk.byteLength; if (total <= size) buffers.push(chunk); });
      stream.once('error', () => callback(failure('Message not received', 451)));
      stream.once('end', () => {
        if (total > size || stream.sizeExceeded) { callback(failure('Message too large', 552)); return; }
        const to = session.envelope.rcptTo[0]?.address;
        if (!to) { callback(failure('Missing recipient', 550)); return; }
        const mail = Buffer.concat(buffers);
        void (async () => {
          const parsed = await simpleParser(mail, { skipImageLinks: true, skipTextToHtml: true });
          if (parsed.attachments.length > 0) throw failure('Attachments are unsupported', 550);
          const idempotency = createHash('sha256').update(to).update('\0').update(mail).digest('hex');
          const result = await fetch(route, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
            headers: { authorization: `Bearer ${await secret(config.apiTokenFile)}`, 'content-type': 'application/json' },
            body: JSON.stringify({ idempotency_key: idempotency, to, subject: parsed.subject ?? '',
              text: parsed.text ?? '', html: typeof parsed.html === 'string' ? parsed.html : null }),
          });
          await result.body?.cancel();
          if (result.status === 202) return;
          throw failure('Message was rejected by Core', [400, 403, 409, 413].includes(result.status) ? 550 : 451);
        })().then(() => callback(), (error: unknown) => callback(
          failure('Message could not be admitted', typeof error === 'object' && error && 'responseCode' in error ? Number(error.responseCode) : 451),
        ));
      });
    },
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    const listening = () => { server.off('error', reject); ready(); };
    if (config.unix) server.server.listen(config.unix, listening);
    else server.listen(config.port, config.host, listening);
  });
  server.on('error', () => console.error('Private SMTP ingress unavailable'));
  return { stop: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

if (import.meta.main) {
  const file = Bun.argv[2];
  if (!file) throw new Error('usage: bun apps/mail-relay/server.ts CONFIG.json');
  const config = await Bun.file(file).json() as RelayConfig;
  if (config.localFixture) throw new Error('demo-only SMTP setting is unavailable in standalone mode');
  const relay = await startMailRelay(config);
  process.on('SIGTERM', () => { void relay.stop(); });
  process.on('SIGINT', () => { void relay.stop(); });
}
