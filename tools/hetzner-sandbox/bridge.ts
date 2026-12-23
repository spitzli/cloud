// Node development host only. No transport options, browser headers or upstream
// URLs are accepted from the UI.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { DescMessage, Message } from "@bufbuild/protobuf";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import { createGrpcTransport } from "@connectrpc/connect-node";
import { VirtualMachines } from "@spitzli/hetzner";

const fixtureId = "9007199254740993";
type Native = { implementation: ServiceImpl<typeof VirtualMachines>; close: () => void };
type Ready = { origin: string; installationId: string; service: string; scenario: string };

export async function nativeHetzner(scenario: string, source?: string, service = VirtualMachines): Promise<Native> {
  if (!["empty", "populated", "lost-create"].includes(scenario)) {
    throw new Error("Native Hetzner scenarios are empty, populated and lost-create.");
  }
  const launcher = fileURLToPath(new URL("./run.sh", import.meta.url));
  const env = Object.fromEntries(["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME"]
    .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
  const args = ["--scenario", scenario, "--bridge"];
  if (source !== undefined) {
    if (!source.trim()) throw new Error("Missing trusted Hetzner source directory.");
    args.push("--native-source", source);
  }
  const child = spawn(launcher, args, {
    stdio: ["pipe", "pipe", "inherit"], detached: true, env,
  });
  const rpcToken = randomBytes(32).toString("hex");
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    process.off("exit", close);
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
    child.stdin.destroy();
    // POSIX detached children lead a distinct process group, including Cargo
    // and rustc if startup was interrupted before the native test binary ran.
    if (child.pid) {
      try { process.kill(-child.pid, "SIGTERM"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
    }
  }
  process.once("exit", close);
  child.once("exit", close);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    const ready = await new Promise<Ready>((resolve, reject) => {
      const reader = createInterface({ input: child.stdout });
      const timer = setTimeout(() => reject(new Error("Native sandbox startup timed out.")), 300_000);
      const cleanup = () => { clearTimeout(timer); reader.close(); child.stdout.resume(); };
      reader.once("close", () => {
        clearTimeout(timer);
        reject(new Error(source
          ? "Native sandbox failed to rebuild. Check the source checkout and compiler output."
          : "Native sandbox stopped before readiness. Check the pinned plugin and offline Rust dependencies."));
      });
      child.once("error", reject);
      child.stdin.once("error", () => { close(); reject(new Error("Native sandbox pipe closed.")); });
      child.stdin.write(rpcToken);
      reader.on("line", line => {
        if (!line.startsWith("{")) return;
        try {
          const info = JSON.parse(line) as Ready;
          if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(info.origin)
              || info.scenario !== scenario || info.service !== service.typeName
              || !/^[0-9a-f-]{36}$/.test(info.installationId)) throw new Error("Invalid sandbox handshake.");
          resolve(info);
        } catch (error) {
          reject(error instanceof Error ? error : new Error("Invalid sandbox handshake."));
        } finally {
          cleanup();
        }
      });
    });
    const transport = createGrpcTransport({ baseUrl: ready.origin, defaultTimeoutMs: 10_000 });
    const implementation = Object.fromEntries(Object.values(service.method).map(method => {
      if (method.methodKind !== "unary") throw new Error("Expected unary VM RPCs.");
      return [method.localName, async (input: Message, ctx: HandlerContext) => {
        if (closed) throw new ConnectError("Native sandbox stopped.", Code.Unavailable);
        if (("sshHostPrivateKey" in input && input.sshHostPrivateKey) ||
            ("sshAuthorizedKey" in input && input.sshAuthorizedKey)) {
          throw new ConnectError("Use the built-in sandbox SSH fixture.", Code.InvalidArgument);
        }
        let request: Message | Record<string, unknown> = input;
        if ("installationId" in input) {
          if (input.installationId !== fixtureId) throw new ConnectError("Unknown sandbox installation.", Code.NotFound);
          // Pass an initializer so protobuf-es constructs the nested RequestContext.
          request = { ...input, $typeName: undefined, installationId: ready.installationId,
            ...("hostLabel" in input && !input.hostLabel ? { hostLabel: "lch-cloud" } : {}),
            context: ("context" in input && input.context) || { requestId: randomUUID() } };
        }
        const headers = { authorization: "Bearer " + rpcToken };
        try {
          const response = await transport.unary<DescMessage, DescMessage>(method, ctx.signal, ctx.timeoutMs(), headers, request);
          return response.message;
        } catch(error) {
          throw new ConnectError("Native fixture request failed", ConnectError.from(error).code);
        }
      }];
    })) as unknown as ServiceImpl<typeof VirtualMachines>;
    return { implementation, close };
  } catch (error) {
    close();
    throw error;
  }
}
