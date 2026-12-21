import { paths, prepare } from "./provider-settings.js";

prepare(paths);

if (process.env.SPITZLI_CLOUDFLARE_LIVE === "1") {
  const { prepareCloudflare } = await import("./cloudflare-store.js");
  prepareCloudflare();
}
if (process.env.SPITZLI_COMPUTE_LIVE === "1") {
  const { compute } = await import("./compute-live.js");
  compute("hetzner").prepare();
  compute("dedicated-vm").prepare();
}
if (process.env.SPITZLI_STRIPE_LIVE === "1") {
  const { prepareStripe } = await import("./stripe-bootstrap.js");
  prepareStripe();
}
