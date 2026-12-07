import { build } from "esbuild";
import path from "path";

build({
  entryPoints: ["viper_triage.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "dist/viper_triage.js",
  sourcemap: false,
  minify: false,
  keepNames: true,
  // The AWS SDK v3 clients are provided by the Lambda nodejs22 runtime — don't bundle them.
  external: ["@aws-sdk/*"],
  nodePaths: [path.resolve(__dirname, "node_modules")],
})
  .then(() => console.log("Build complete: dist/viper_triage.js"))
  .catch(err => {
    console.error("Build failed:", err);
    process.exit(1);
  });
