import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";

// These three integrations have REST, CLI and runner interfaces respectively.
// This adapter feeds the local action panel without publishing fictitious RPCs.
type Input = Record<string, unknown>;
type Action = { sample: Input; run: (input: Input) => unknown };
type Page = { actions: Record<string, Action> };
type Domain = {
  id: string;
  hostname: string;
  kind: "managed" | "custom";
  status: "awaiting_dns" | "routing_pending" | "active";
  challenge?: { name: string; type: "TXT"; value: string };
};

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const reserved = new Set(["admin", "api", "auth", "console", "docs", "login", "mail", "mcp", "registry", "status", "support", "www"]);
const sampleId = "9007199254740993";
function invalid(): never {
  throw new ConnectError("Invalid fixture input.", Code.InvalidArgument);
}
function exact(input: Input, fields: string[]) {
  if (Object.keys(input).some(k => !fields.includes(k))) invalid();
}
function text(value: unknown): string {
  return typeof value === "string" && value.length ? value : invalid();
}
function object(value: unknown): Input {
  if (value === null || Array.isArray(value) || typeof value !== "object") invalid();
  return value as Input;
}

// The dev project owns one isolated application. Verification consumes a
// synthetic TXT proof and never performs a DNS lookup or publishes a route.
function domains(empty: boolean): Page {
  const items = new Map<string, Domain>();
  let next = BigInt(sampleId);
  function claim(input: Input) {
    const { kind } = input;
    let hostname: string;
    if (kind === "custom") {
      exact(input, ["kind", "hostname"]);
      hostname = text(input.hostname).toLowerCase().replace(/\.$/, "");
      if (hostname.length + "_spitzli-verify.".length > 253 || !hostname.endsWith(".test") ||
          !hostname.split(".").every(part => label.test(part))) invalid();
    } else if (kind === "managed") {
      exact(input, ["kind", "slug", "zone"]);
      const slug = text(input.slug ?? "demo").toLowerCase();
      const zone = input.zone ?? "space";
      if (!label.test(slug) || reserved.has(slug) || (zone !== "space" && zone !== "site")) invalid();
      hostname = slug + ".spitzli." + zone + ".test";
    } else invalid();
    if ([...items.values()].some(item => item.hostname === hostname))
      throw new ConnectError("Hostname already claimed.", Code.AlreadyExists);
    const id = String(next++);
    const entry: Domain = { id, hostname, kind, status: kind === "custom" ? "awaiting_dns" : "routing_pending" };
    if (kind === "custom") entry.challenge = { name: "_spitzli-verify." + hostname, type: "TXT", value: "sandbox-" + id };
    items.set(id, entry);
    return structuredClone(entry);
  }
  function lookup(input: Input) {
    exact(input, ["id"]);
    const item = items.get(text(input.id));
    if (!item) throw new ConnectError("Unknown domain.", Code.NotFound);
    return item;
  }
  if (!empty) {
    claim({ kind: "custom", hostname: "store.example.test" });
    const demo = claim({ kind: "managed" });
    items.get(demo.id)!.status = "active";
  }
  return { actions: {
    list: { sample: {}, run(input) { exact(input, []); return { items: structuredClone([...items.values()]) }; } },
    claim: { sample: { kind: "custom", hostname: "app.example.test" }, run: claim },
    verify: { sample: { id: sampleId }, run(input) {
      const item = lookup(input);
      if (item.challenge) {
        delete item.challenge;
        item.status = "routing_pending";
      }
      return structuredClone(item);
    } },
    remove: { sample: { id: sampleId }, run(input) {
      items.delete(lookup(input).id);
      return { status: 204 };
    } },
  } };
}

// Mirror git-builder's JSON output. The digest identifies a fixture only.
// No checkout, Docker daemon, subprocess, registry access or image creation.
function buildkit(): Page {
  return { actions: {
    build: {
      sample: { repository: "fixture", commit: "cd".repeat(20), image_repository: "localhost:5000/demo" },
      run(input) {
        exact(input, ["repository", "commit", "image_repository"]);
        const commit = text(input.commit);
        const image = text(input.image_repository);
        const registry = /^(?:localhost|127\.0\.0\.1):(\d{1,5})(?:\/[a-z0-9][a-z0-9_.-]*)+$/.exec(image);
        if (input.repository !== "fixture" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit) ||
            !registry || Number(registry[1]) < 1 || Number(registry[1]) > 65535) invalid();
        const digest = createHash("sha256").update("sandbox:" + commit).digest("hex");
        return { commit, image: image + "@sha256:" + digest };
      },
    },
  } };
}

// Simulate the non-secret portion of PUT/DELETE /v2/instances/{instance}.
// Each poll advances one step. The server never accepts values or viewer data.
function dedicated(empty: boolean): Page {
  type Slot = { generation: number; deleting: boolean; step: number };
  const slots = new Map<string, Slot>();
  if (!empty) slots.set(sampleId, { generation: 1, deleting: false, step: 4 });
  const action = (deleting: boolean): Action => ({
    sample: {
      instance: sampleId, job: "9007199254740994", generation: 2, host: "demo.example.test",
      deploy: { engine: "helm", sha256: "ab".repeat(32) }, target: { vm_profile: "small", address_domain: "example.test" },
      headers: { "idempotency-key": sampleId + "-2", "x-request-id": "demo-request" },
    },
    run(input) {
      exact(input, ["instance", "job", "generation", "host", "deploy", "target", "headers"]);
      const headers = object(input.headers), deploy = object(input.deploy), target = object(input.target);
      exact(headers, ["idempotency-key", "x-request-id"]);
      exact(deploy, ["engine", "sha256"]);
      exact(target, ["vm_profile", "address_domain"]);
      const { instance, generation } = input;
      if (instance !== sampleId || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation <= 0 ||
          headers["idempotency-key"] !== instance + "-" + generation || !/^[\w-]{8,128}$/.test(text(headers["x-request-id"])) ||
          !/^[1-9]\d{0,18}$/.test(text(input.job)) || !label.test(text(target.vm_profile)) ||
          target.address_domain !== "example.test" || !text(input.host).endsWith(".example.test") ||
          !label.test(text(input.host).slice(0, -".example.test".length))) return { status: 400 };
      const previous = slots.get(instance);
      if (previous && (previous.generation > generation || previous.deleting && !deleting)) return { status: 409 };
      if (!deleting && (deploy.engine !== "helm" || !/^[a-f0-9]{64}$/.test(text(deploy.sha256)))) return { status: 422 };
      const slot = previous && previous.generation === generation && previous.deleting === deleting
        ? previous : { generation, deleting, step: 0 };
      slots.set(instance, slot);
      const steps = deleting ? ["dns_removal", "server_removal", "storage_removal"] : ["server", "dns", "deploy", "health"];
      const progress = steps[slot.step];
      const echo = { "x-spitzli-generation": String(generation) };
      if (progress) {
        slot.step++;
        return { status: 202, headers: echo, body: { progress } };
      }
      if (!deleting) return { status: 200, headers: echo };
      return { status: 204, headers: { ...echo, "x-spitzli-report": JSON.stringify({ dns: "absent", server: "absent", storage: "absent" }) } };
    },
  });
  return { actions: { apply: action(false), delete: action(true) } };
}

export function localPage(id: string, scenario: string): Page | undefined {
  const empty = scenario === "empty";
  const page = id === "app-domains" ? domains(empty) : id === "buildkit" ? buildkit() :
    id === "dedicated-vm" ? dedicated(empty) : undefined;
  if (page && scenario === "read-only") {
    for (const [name, action] of Object.entries(page.actions)) {
      if (name !== "list") action.run = () => { throw new ConnectError("Read-only fixture.", Code.PermissionDenied); };
    }
  }
  return page;
}
