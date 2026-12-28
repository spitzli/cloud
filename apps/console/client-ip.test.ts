import { expect, test } from "bun:test";
import type { Fetch } from "./auth.js";
import { clientIp, clientIpForwarding } from "./client-ip.js";

test("X-Real-IP counts only from an explicitly trusted loopback proxy", () => {
  const headers = new Headers({ "x-real-ip": "203.0.113.7" });
  for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    expect(clientIp(headers, peer, true)).toBe("203.0.113.7");
    expect(clientIp(headers, peer, false)).toBe(peer);
  }
  expect(clientIp(headers, "198.51.100.4", true)).toBe("198.51.100.4");
  expect(clientIp(new Headers({ "x-real-ip": "spoofed" }), "127.0.0.1", true)).toBe("127.0.0.1");
  expect(clientIp(headers, undefined, true)).toBeUndefined();
});

test("Concurrent requests forward their own address, and only to Core", async () => {
  const seen: string[] = [];
  const fetcher: Fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push(`${url} ${headers.get("x-real-ip")} ${headers.get("authorization")}`);
    return Promise.resolve(new Response());
  };
  const forwarding = clientIpForwarding({ coreOrigin: "http://127.0.0.1:8080", trustProxyIp: true }, fetcher);
  const visit = (address: string) => forwarding.run(
    new Request("https://console.example/", { headers: { "x-real-ip": address } }), "127.0.0.1", async () => {
      await Bun.sleep(1);
      await forwarding.fetcher("http://127.0.0.1:8080/v1/x", { headers: { Authorization: address } });
      await forwarding.fetcher("http://127.0.0.1:80801/", {});
      await forwarding.fetcher("https://issuer.example/token", {});
    });
  await Promise.all([visit("203.0.113.1"), visit("203.0.113.2")]);
  expect(seen.sort()).toEqual([
    "http://127.0.0.1:8080/v1/x 203.0.113.1 203.0.113.1", "http://127.0.0.1:8080/v1/x 203.0.113.2 203.0.113.2",
    "http://127.0.0.1:80801/ null null", "http://127.0.0.1:80801/ null null",
    "https://issuer.example/token null null", "https://issuer.example/token null null",
  ]);
});
