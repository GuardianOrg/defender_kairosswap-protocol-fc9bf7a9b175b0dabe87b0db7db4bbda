import { build } from "esbuild";
import path from "path";

build({
  entryPoints: ["handler.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "dist/krystals.js",
  sourcemap: false,
  minify: false,
  keepNames: true,
  // The scorer lives in packages/nextjs/utils/krystals; resolve its imports (viem) against this lambda's node_modules.
  nodePaths: [path.resolve(__dirname, "node_modules")],
}).then(() => {
  console.log("Build complete: dist/krystals.js");
}).catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
