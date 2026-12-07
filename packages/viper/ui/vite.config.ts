import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

// Root defaults to this config file's dir (packages/viper/ui). The build lands in
// ui/dist, which `viper ui` serves. In dev, `vite` proxies /api to the node server.
export default defineConfig({
  plugins: [preact()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    port: 4311,
    proxy: { "/api": "http://127.0.0.1:4310" },
  },
});
