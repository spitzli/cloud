import { oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { emailOTP, jwt } from "better-auth/plugins";
import type { BetterAuthOptions } from "better-auth";
import type { Pool } from "pg";
import { clients, type Settings } from "./config";

const basePath = "/api/auth";
const accountClaim = "urn:spitzli:auth:account-type";

function options(settings: Settings, pool: Pool, sendCode: (email: string, otp: string) => Promise<void>) {
  const issuer = settings.authOrigin + basePath;
  return {
    appName: "Spitzli Auth",
    baseURL: settings.authOrigin,
    basePath,
    database: pool,
    secret: settings.secret,
    trustedOrigins: [settings.authOrigin],
    // Request audit is emitted at the HTTP boundary without provider payloads or credentials.
    logger: { disabled: true },
    disabledPaths: ["/token"],
    advanced: {
      backgroundTasks: { handler: (task: Promise<unknown>) => {
        void task.catch(() => console.error(JSON.stringify({ event: "auth.background_task_failed" })));
      } },
      useSecureCookies: settings.authOrigin.startsWith("https:"),
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax" as const },
      ipAddress: { ipAddressHeaders: ["x-spitzli-peer-ip"] },
    },
    rateLimit: { enabled: true, storage: "database" as const },
    session: { expiresIn: 8 * 60 * 60 },
    databaseHooks: { session: { create: { after: async (session, context) => {
      console.info(JSON.stringify({ event: "auth.session_created", subject: session.userId,
        requestId: context?.request?.headers.get("x-spitzli-request-id") }));
    } } } },
    plugins: [
      jwt({ disableSettingJwtHeader: true, jwt: { issuer }, jwks: { keyPairConfig: { alg: "RS256" } } }),
      emailOTP({
        disableSignUp: !settings.openRegistration,
        expiresIn: 300, otpLength: 8, allowedAttempts: 3,
        storeOTP: "hashed",
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "sign-in") throw new Error("Unsupported verification purpose");
          await sendCode(email, otp);
        },
      }),
      oauthProvider({
        loginPage: "/login", consentPage: "/consent",
        scopes: ["openid", "email", "profile"], grantTypes: ["authorization_code"],
        accessTokenExpiresIn: 300, allowDynamicClientRegistration: false,
        advertisedMetadata: { token_endpoint_auth_methods_supported: ["none"] },
        clientPrivileges: () => false, resourcePrivileges: () => false,
        enforcePerClientResources: true,
        customUserInfoClaims: ({ jwt }) => jwt.azp === "spitzli-account" ? { [accountClaim]: "customer" } : {},
      }),
    ],
  } satisfies BetterAuthOptions;
}

// A dedicated Auth database is owned by this service. Register only its two first-party clients.
export async function migrate(settings: Settings, pool: Pool) {
  const lock = await pool.connect();
  try {
    await lock.query("select pg_advisory_lock(738522913)");
    const migrations = await getMigrations(options(settings, pool, async () => {}));
    await migrations.runMigrations();
    await lock.query("begin");
    for (const client of clients(settings)) {
      await lock.query(`insert into "oauthResource" (id, identifier, name, "createdAt", "updatedAt")
        values ($1,$2,$2,now(),now()) on conflict (identifier) do nothing`, [crypto.randomUUID(), client.audience]);
      await lock.query(`insert into "oauthClient"
        (id, "clientId", name, "redirectUris", scopes, "grantTypes", "responseTypes", "applicationType",
         "tokenEndpointAuthMethod", "requirePKCE", "skipConsent", "createdAt", "updatedAt")
        values ($1,$2,$2,$3,'["openid","email","profile"]','["authorization_code"]','["code"]','web','none',true,true,now(),now())
        on conflict ("clientId") do update set "redirectUris" = excluded."redirectUris", "updatedAt" = now()`,
        [crypto.randomUUID(), client.id, JSON.stringify([client.callback])]);
      await lock.query('delete from "oauthClientResource" where "clientId"=$1 and "resourceId"<>$2', [client.id, client.audience]);
      await lock.query(`insert into "oauthClientResource" (id,"clientId","resourceId","createdAt")
        values ($1,$2,$3,now()) on conflict ("clientId","resourceId") do nothing`, [crypto.randomUUID(), client.id, client.audience]);
    }
    await lock.query("commit");
  } catch (error) {
    await lock.query("rollback");
    throw error;
  } finally {
    try { await lock.query("select pg_advisory_unlock(738522913)"); } finally { lock.release(); }
  }
}

export async function admit(pool: Pool, rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(email)) throw new Error("Invalid email address");
  const { rows } = await pool.query(`insert into "user" (id,email,name,"emailVerified","createdAt","updatedAt")
    values ($1,$2,'',false,now(),now()) on conflict (email) do nothing returning id`, [crypto.randomUUID(), email]);
  if (rows.length) console.info(JSON.stringify({ event: "auth.address_admitted", subject: rows[0].id }));
}

const publicRoutes = new Set([
  "GET /jwks", "GET /oauth2/authorize", "GET /oauth2/userinfo", "POST /oauth2/token",
  "POST /email-otp/send-verification-otp", "POST /sign-in/email-otp", "POST /sign-out",
  "POST /oauth2/consent",
]);
const browserRoutes = new Set(["/email-otp/send-verification-otp", "/sign-in/email-otp", "/sign-out", "/oauth2/consent"]);

export function createIssuer(settings: Settings, pool: Pool, sendCode: (email: string, otp: string) => Promise<void>) {
  const auth = betterAuth(options(settings, pool, sendCode));
  // Publish only the capabilities exposed by this distribution's HTTP routes.
  async function metadata(request: Request, openid: boolean) {
    const source = openid ? await auth.api.getOpenIdConfig({ request, asResponse: false }) : await auth.api.getOAuthServerConfig({ request, asResponse: false });
    const fields = ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri", "scopes_supported",
      "response_types_supported", "response_modes_supported", "grant_types_supported",
      "token_endpoint_auth_methods_supported", "code_challenge_methods_supported", "authorization_response_iss_parameter_supported",
      "userinfo_endpoint", "id_token_signing_alg_values_supported", "subject_types_supported", "claims_parameter_supported", "claims_supported"];
    const document = Object.fromEntries(Object.entries(source).filter(([field]) => fields.includes(field)));
    return Response.json(document, { headers: { "cache-control": "public, max-age=15" } });
  }
  const firstPartyClients = clients(settings);
  return async function handle(request: Request, peerAddress: string, requestId = crypto.randomUUID()) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET") {
      if (path === basePath + "/.well-known/openid-configuration") return metadata(request, true);
      if (path === "/.well-known/oauth-authorization-server" + basePath || path === basePath + "/.well-known/oauth-authorization-server") return metadata(request, false);
      if (path === "/login" || path === "/consent" || path === "/login.js") {
        const file = path === "/login.js" ? "login.js" : path === "/consent" ? "consent.html" : "login.html";
        return new Response(Bun.file(new URL(file, import.meta.url)), { headers: {
          "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8",
          "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
        } });
      }
    }
    const route = path.slice(basePath.length);
    if (!path.startsWith(basePath + "/") || !publicRoutes.has(`${request.method} ${route}`)) {
      return new Response(null, { status: 404 });
    }
    if (browserRoutes.has(route) && (request.headers.get("origin") !== settings.authOrigin ||
        request.headers.get("content-type")?.split(";")[0] !== "application/json")) return new Response(null, { status: 403 });
    if (route === "/oauth2/authorize" && !url.searchParams.has("resource")) {
      const client = firstPartyClients.find(entry => entry.id === url.searchParams.get("client_id"));
      if (client) url.searchParams.set("resource", client.audience);
    }
    const forwarded = new Request(url, request);
    forwarded.headers.set("x-spitzli-peer-ip", peerAddress);
    forwarded.headers.set("x-spitzli-request-id", requestId);
    return auth.handler(forwarded);
  };
}


// Refuse to serve if the active origin or callbacks diverge from the migrated profile.
export async function checkReadiness(settings: Settings, pool: Pool, handle: ReturnType<typeof createIssuer>) {
  for (const client of clients(settings)) {
    const result = await pool.query(`select c."redirectUris", cr."resourceId" from "oauthClient" c
      join "oauthClientResource" cr on cr."clientId"=c."clientId"
      join "oauthResource" r on r.identifier=cr."resourceId"
      where c."clientId"=$1 and c."requirePKCE" and c."tokenEndpointAuthMethod"='none'
      and not coalesce(c.disabled,false) and not coalesce(r.disabled,false)`, [client.id]);
    const [row] = result.rows;
    if (result.rowCount !== 1 || row.resourceId !== client.audience || row.redirectUris?.length !== 1 || row.redirectUris[0] !== client.callback) {
      throw new Error("Run the Auth migration with the selected issuer and Console origins");
    }
  }
  const response = await handle(new Request(settings.authOrigin + basePath + "/jwks"), "127.0.0.1");
  if (!response.ok || !(await response.json()).keys?.some((key: { kty?: string; alg?: string }) => key.kty === "RSA" && key.alg === "RS256")) {
    throw new Error("Spitzli Auth has no usable RS256 signing key");
  }
}
