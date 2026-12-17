import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ConsoleConfig } from "../console/auth.js";
import { openStepUp, stepUpCookies } from "./server.js";

test("Step-up ID tokens larger than one cookie survive the round trip; oversized ones are reported", () => {
  const config = { key: randomBytes(32) } as ConsoleConfig;
  const jwt = (length: number) => `${"a".repeat(20)}.${"b".repeat(length - 42)}.${"c".repeat(20)}`;
  const stored = (idToken?: string) => {
    const cookies = stepUpCookies(config, idToken);
    for (const cookie of cookies) expect(cookie.length).toBeLessThan(4000);
    const header = cookies.map(cookie => cookie.split(";", 1)[0]!).filter(pair => !pair.endsWith("=")).join("; ");
    return openStepUp(config, new Request("https://operator.example/", { headers: { cookie: header } }));
  };
  // ZITADEL ID tokens with group claims exceed the former 2600-character limit.
  const large = jwt(4000);
  expect(stored(large)?.idToken).toBe(large);
  expect(stored(jwt(800))?.idToken).toBe(jwt(800));
  expect(stored(jwt(9000))).toMatchObject({ problem: "oversized" });
  expect(stored(undefined)).toMatchObject({ problem: "missing" });
  expect(stored(large)?.issued).toBeGreaterThan(0);
});
