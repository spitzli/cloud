// The caller starts the real Core gateway, isolated database and fixture issuer.
// Short-lived credentials enter this process exclusively through the test pipe.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { now, sealCookie, type ConsoleConfig } from "../apps/console/auth.js";
import { createOperator, stepUpCookies } from "../apps/operator/server.js";
import { installationId, operatorClient } from "../apps/operator/plugin-client.js";

const { coreOrigin, accessToken, stepUp, installation } = JSON.parse(await Bun.stdin.text()) as {
  coreOrigin: string;
  accessToken: string;
  stepUp: string;
  installation: string;
};
assert.match(coreOrigin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
assert.ok(installationId(installation));
const config: ConsoleConfig = {
  origin: "https://staff.example",
  basePath: "/operator",
  coreOrigin,
  issuer: "https://staff.example",
  clientId: "staff",
  scopes: "openid",
  key: randomBytes(32),
  bind: "127.0.0.1",
  port: 0,
};
const session = sealCookie(
  config,
  "__Secure-spitzli-operator-session",
  { csrf: "plugin-control-fixture", accessToken },
  now() + 120,
  "/operator",
).split(";")[0]!;
const cookie = [session, ...stepUpCookies(config, stepUp).map((c) => c.split(";")[0])].join("; ");
const app = createOperator(config);
const client = operatorClient({ origin: coreOrigin, accessToken });
const live = (await client.catalog()).find((p) => p.id === installation);
assert.ok(
  live &&
    live.state === "active" &&
    live.actions.some((a) => a.name === "greet" && live.grants.includes(a.permission)),
);
const dir = mkdtempSync(join(tmpdir(), "spitzli-operator-fixture-"));
try {
  const credential = join(dir, "staff");
  writeFileSync(credential, accessToken, { mode: 0o600 });
  const cli = Bun.spawn(
    [process.execPath, join(import.meta.dir, "../apps/operator/plugin-cli.ts"), "describe", installation],
    {
      env: { SPITZLI_OPERATOR_ORIGIN: coreOrigin, SPITZLI_OPERATOR_TOKEN_FILE: credential },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const result = (await new Response(cli.stdout).json()) as { revision: number };
  assert.equal(await cli.exited, 0);
  assert.equal(result.revision, live.revision);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ locale: "de", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7500);
  let submissions = 0;
  await page.route("**/*", async (route) => {
    const req = route.request();
    if (new URL(req.url()).origin !== config.origin) return route.abort();
    if (req.method() === "POST") submissions++;
    const response = await app(
      new Request(req.url(), {
        method: req.method(),
        headers: { ...req.headers(), cookie, "accept-language": "de" },
        body: req.postData(),
      }),
    );
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  const base = config.origin + "/operator/plugins";
  await page.goto(base);
  await page.locator('a[href="/operator/plugins/control/' + installation + '"]').click();
  await page.getByRole("link", { name: "Aktionen", exact: true }).click();
  const greet = page.locator('form:has(input[name="action"][value="greet"])');
  await greet.getByRole("textbox").fill("Browser");
  if (await greet.getByRole("checkbox").count()) await greet.getByRole("checkbox").check();
  const submitted = page.waitForResponse((r) => r.request().method() === "POST");
  await greet.getByRole("button").click();
  assert.equal((await submitted).status(), 200);
  await page.getByRole("status").getByText("Hallo Browser", { exact: true }).waitFor();
  assert.equal(submissions, 1);
  assert.equal((await page.content()).includes(accessToken), false);
  assert.equal((await page.content()).includes(stepUp), false);
  console.log("Operator SDK, CLI and Chromium passed against the active plugin.");
} finally {
  await browser.close();
}
