import { clients, profileSettings } from "./config";

export function profile(config: ReturnType<typeof profileSettings>) {
  const issuer = config.authOrigin + "/api/auth";
  const [product, account] = clients(config);
  if (!product || !account) throw new Error("Missing first-party clients");
  return {
    env: { CLOUD_ISSUER: issuer, CLOUD_API_AUDIENCE: product.audience, CLOUD_MCP_AUDIENCE: config.authOrigin + "/resources/mcp" },
    core: { accounts: { audience: account.audience, client_id: account.id, userinfo_url: issuer + "/oauth2/userinfo",
      required_userinfo_claim: { name: "urn:spitzli:auth:account-type", value: "customer" },
      self_service_registration: config.openRegistration } },
    console: { issuer, clientId: product.id, scopes: "openid email profile", accounts: {
      clientId: account.id, scopes: "openid email profile", registration: config.openRegistration ? { prompt: false } : false,
    } },
  };
}

if (import.meta.main) {
  const settings = profile(profileSettings());
  const output = process.argv[2];
  if (output === "env") {
    for (const [key, value] of Object.entries(settings.env)) console.log(`export ${key}='${value.replaceAll("'", "'\\''")}'`);
  } else if (output === "core" || output === "console") {
    console.log(JSON.stringify(settings[output], null, 2));
  } else {
    throw new Error("Expected profile.ts env, core or console");
  }
}
