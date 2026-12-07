import { build } from "esbuild";
import path from "path";

build({
  entryPoints: ["keeper.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "dist/keeper.js",
  sourcemap: false,
  minify: false,
  keepNames: true,
  // Resolve shared imports against this lambda's node_modules
  nodePaths: [path.resolve(__dirname, "node_modules")],
}).then(() => {
  console.log("Build complete: dist/keeper.js");
}).catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
