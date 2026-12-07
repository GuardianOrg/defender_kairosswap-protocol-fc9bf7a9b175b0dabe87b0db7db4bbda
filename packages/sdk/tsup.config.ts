import { type Options, defineConfig } from "tsup";

const shared: Options = {
  dts: true,
  sourcemap: true,
  treeshake: true,
  target: "es2020",
  // "@kairosswap/sdk": the react entry imports the core by name, so both entries share one copy.
  external: ["@kairosswap/sdk", "viem", "wagmi", "react", "@tanstack/react-query"],
};

export default defineConfig([
  { ...shared, entry: { index: "src/index.ts" }, format: ["esm", "cjs"] },
  // ESM only: wagmi is ESM-only, so a CommonJS build would require() it and throw ERR_REQUIRE_ESM.
  { ...shared, entry: { "react/index": "src/react/index.ts" }, format: ["esm"] },
]);
