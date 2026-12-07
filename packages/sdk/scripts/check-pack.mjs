// Fails unless the npm tarball holds only this package's own files: nothing from elsewhere in the
// monorepo, no machine paths, and no code or types pulled in from outside src/. Runs in CI
// (lint:package) and before every publish (prepublishOnly), so it covers manual and workflow
// releases alike. npm runs prepublishOnly BEFORE prepack/prepare, so never build in those hooks:
// the published dist would then be one this check never saw.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(pkgDir, "src") + sep;
const distDir = join(pkgDir, "dist") + sep;
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));

const ALLOWED_FILES = new Set(["package.json", "README.md", "LICENSE", "CHANGELOG.md"]);
const ALLOWED_DIRS = ["dist/", "src/"];

// Packages the shipped code and types may import: declared dependencies and peers, Node builtins
// and this package itself (the react entry imports the core by name).
const IMPORTABLE = new Set([pkg.name, ...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
// viem's own type dependency: the .d.ts bundler references it directly for types viem exposes.
const IMPORTABLE_IN_TYPES = new Set([...IMPORTABLE, "abitype"]);

// Text that only appears when something from outside the package (or the build machine) got in.
const FORBIDDEN = [
  [/(?<![\w.-])\/(?:Users|home|root|private|tmp|var)\//, "absolute machine path"],
  [/\b[A-Za-z]:[\\/](?:Users|Windows|home)\b/i, "absolute Windows path"],
  [/file:\/\//, "file:// URL"],
  [/packages\//, "monorepo path (packages/...); link the npm or repository URL instead"],
  [/kairos-protocol/, "local checkout name"],
  [/\.claude\b/, "agent config path"],
  [/contracts\/lib\//, "Solidity source path"],
  [/scaffold-eth/, "app source path"],
  [/deployments\/(?:mainnet|sepolia|base)/, "deployment record path"],
  [/\btasks\/|lessons\.md/, "internal notes path"],
];

// import/export ... from "x", import("x"), import "x", require("x")
const SPECIFIER = /(?<!["'\w.])(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*)["']([^"'\s]+)["']/g;
const packageName = spec => (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]);

const errors = [];

function checkImports(file, text, root, importable) {
  for (const [, spec] of text.matchAll(SPECIFIER)) {
    if (spec.startsWith(".")) {
      const target = resolve(dirname(join(pkgDir, file)), spec);
      if (!target.startsWith(root)) errors.push(`${file}: imports ${spec}, which is outside ${relative(pkgDir, root)}/`);
    } else if (!spec.startsWith("node:") && !importable.has(packageName(spec))) {
      errors.push(`${file}: imports "${spec}", which is not a declared dependency or peer`);
    }
  }
}

const [pack] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  }),
);
const files = pack.files.map(f => f.path);

if (!files.some(f => f.startsWith("dist/"))) errors.push("dist/ is missing: build before packing");

for (const file of files) {
  if (!ALLOWED_FILES.has(file) && !ALLOWED_DIRS.some(d => file.startsWith(d))) {
    errors.push(`${file}: not an allowed package file`);
    continue;
  }
  const text = readFileSync(join(pkgDir, file), "utf8");
  let scanned = text;

  if (file.endsWith(".map")) {
    const map = JSON.parse(text);
    // Every bundled source must be one of this package's src/ files.
    for (const source of map.sources) {
      const abs = resolve(dirname(join(pkgDir, file)), map.sourceRoot ?? "", source);
      if (!abs.startsWith(srcDir)) errors.push(`${file}: bundles ${source}, which is outside src/`);
    }
    // Scan the embedded sources; the "sources" paths are checked above.
    scanned = (map.sourcesContent ?? []).join("\n");
  } else if (file === "package.json") {
    // The repository field must name this package's directory for npm trusted publishing.
    const manifest = JSON.parse(text);
    if (manifest.repository) manifest.repository = { ...manifest.repository, directory: undefined };
    scanned = JSON.stringify(manifest);
  } else if (/^src\/.*\.tsx?$/.test(file)) {
    // Type-only imports vanish from the JS (so from the sourcemaps) but the .d.ts bundler inlines
    // them, so the sources themselves must import nothing from outside src/.
    checkImports(file, text, srcDir, IMPORTABLE);
  } else if (/^dist\/.*\.d\.c?ts$/.test(file)) {
    checkImports(file, text, distDir, IMPORTABLE_IN_TYPES);
  } else if (/^dist\/.*\.c?js$/.test(file)) {
    checkImports(file, text, distDir, IMPORTABLE);
  }

  for (const [pattern, what] of FORBIDDEN) {
    const match = scanned.match(pattern);
    if (match) errors.push(`${file}: ${what}: "${match[0].trim()}"`);
  }
}

if (errors.length) {
  console.error(`check-pack: the package would leak content from outside packages/sdk:\n  ${errors.join("\n  ")}`);
  process.exit(1);
}
console.log(`check-pack: ${files.length} files, all from packages/sdk; no outside content.`);
