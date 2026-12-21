import { assertBuiltPages } from "./pages";
import { isIP } from "node:net";
import { Pool } from "pg";
import nodemailer from "nodemailer";
import { loadSettings, privateURL } from "./config";
import { admit, checkReadiness, createIssuer, migrate } from "./issuer";

const settings = loadSettings();
const pool = new Pool({ connectionString: settings.databaseURL, connectionTimeoutMillis: 5_000 });
pool.on("error", () => console.error(JSON.stringify({ event: "auth.database_connection_error" })));

const command = process.argv[2] ?? "serve";
if (command === "migrate" || command === "admit") {
  try {
    if (command === "migrate") await migrate(settings, pool);
    else await admit(pool, process.argv[3] ?? "");
    console.info(JSON.stringify({ event: `auth.${command}`, result: "ok" }));
  } finally { await pool.end(); }
} else if (command === "serve") {
  const smtp = privateURL(process.env.SPITZLI_AUTH_SMTP_URL_FILE, "SPITZLI_AUTH_SMTP_URL_FILE");
  const from = process.env.SPITZLI_AUTH_MAIL_FROM;
  if (!["smtp:", "smtps:"].includes(smtp.protocol) || smtp.search || smtp.hash || smtp.pathname.replace("/", "")) {
    throw new Error("Configure an SMTP endpoint with TLS and no URL options");
  }
  if (!from || !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(from)) throw new Error("Configure SPITZLI_AUTH_MAIL_FROM");
  const secure = smtp.protocol === "smtps:";
  const mailer = nodemailer.createTransport({
    host: smtp.hostname, port: Number(smtp.port || (secure ? 465 : 587)),
    secure, requireTLS: !secure, ignoreTLS: false,
    auth: smtp.username ? { user: decodeURIComponent(smtp.username), pass: decodeURIComponent(smtp.password) } : undefined,
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
  });
  const handle = createIssuer(settings, pool, async (email, otp) => {
    try {
      await mailer.sendMail({ from: { name: "Spitzli Auth", address: from }, to: [{ name: "", address: email }], subject: "Your Spitzli Cloud sign-in code",
      text: `Your sign-in code is ${otp}. It expires in five minutes.` });
    } catch {
      console.error(JSON.stringify({ event: "auth.sign_in_mail_failed" }));
      throw new Error("Sign-in mail delivery failed");
    }
  });
  await assertBuiltPages();
  await checkReadiness(settings, pool, handle);
  const trustProxy = process.env.SPITZLI_AUTH_TRUST_LOCAL_PROXY_IP === "true";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: settings.port, maxRequestBodySize: 64 * 1024,
    async fetch(request, server) {
      const requestId = crypto.randomUUID();
      const path = new URL(request.url).pathname;
      const proxyIP = trustProxy ? request.headers.get("x-real-ip") : null;
      const peer = proxyIP && isIP(proxyIP) ? proxyIP : server.requestIP(request)?.address ?? "127.0.0.1";
      let response;
      try {
        if (path === "/readyz" && request.method === "GET") {
          await pool.query("select 1");
          response = new Response("ready", { headers: { "cache-control": "no-store" } });
        } else {
          response = await handle(request, peer, requestId);
        }
      } catch {
        response = new Response(null, { status: 503 });
      }
      const outgoing = new Response(response.body, response);
      outgoing.headers.set("x-request-id", requestId);
      console.info(JSON.stringify({ event: "auth.request", requestId, method: request.method,
        route: [404, 503].includes(response.status) ? "unknown" : path, status: response.status }));
      return outgoing;
    },
  });
  const close = async () => { await server.stop(); await pool.end(); mailer.close(); };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
} else {
  throw new Error("Expected serve, migrate or admit");
}
