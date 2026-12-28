// Run in the selected project's directory so its Vite version and config apply.
const vite = await import(Bun.resolveSync("vite", process.cwd())) as typeof import("vite");
const [, , config, requested] = process.argv;
const server = await vite.createServer({
  configFile: config === "lab" ? "vite.lab.ts" : undefined,
  server: {
    host: "127.0.0.1",
    port: requested ? Number(requested) : 5173,
    strictPort: !!requested,
  },
});
await server.listen();
const address = server.httpServer?.address();
if (!address || typeof address === "string" || address.address !== "127.0.0.1" || !process.send) {
  await server.close();
  throw Error("The UI lab requires a loopback listener and a CLI parent.");
}
process.once("disconnect", () => process.exit(0));
process.send(address.port);

export {};
