import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  envDir: false,
  plugins: [sveltekit({ adapter: adapter({ pages: "dist" }) })],
  server: { host: "127.0.0.1", strictPort: true },
});
