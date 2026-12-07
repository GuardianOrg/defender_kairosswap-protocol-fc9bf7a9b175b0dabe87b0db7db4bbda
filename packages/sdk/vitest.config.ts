import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The react entry imports the core by package name (kept external in the build, so one copy
    // ships); resolve it to source in tests.
    alias: { "@kairosswap/sdk": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environmentMatchGlobs: [["test/react/**", "happy-dom"]],
  },
});
