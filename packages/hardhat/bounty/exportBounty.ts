/**
 * exportBounty.ts — generate the KairosSwap bug-bounty / audit export repo from the monorepo.
 *
 * Usage (from packages/hardhat):
 *   pnpm bounty:export [--out <dir>] [--allow-dirty] [--commit -m "msg"] [--generated-at <iso>]
 *   --out defaults to the gitignored <repo>/packages/bounty.
 *
 * ============================================================================================
 * GUIDE FOR THE NEXT AGENT / MAINTAINER
 * ============================================================================================
 *
 * WHAT IT PRODUCES
 *   A standalone, RUNNABLE, hash-pinned snapshot: the in-scope Solidity contracts PLUS a runnable
 *   in-scope Foundry test suite. Output defaults to packages/bounty (gitignored in the monorepo);
 *   that dir is its OWN git repo published to git@github.com:kairosswap/kairos-v1.git (branch main).
 *   It is a REGENERATED SNAPSHOT, not a live feed — re-run + push to update (see PUBLISH LOOP).
 *   No deploy scripts, no hardhat, no keys. A GitHub Actions workflow (.github/workflows/ci.yml,
 *   from templates/ci.yml.tmpl) runs verify.sh + forge build + forge test on every push/PR to main.
 *
 * SCOPE MODEL (manifest `source` categories)
 *   - listed / dependency = AUDIT SCOPE: contracts/ minus dev/ + mocks/ + krystals/ + v1.1/
 *     (exportGlobs minus excludeGlobs), plus the compile closure of those.
 *   - test-support        = RUNNABLE-TEST SUPPORT, NOT audited: test-foundry/ (minus dev/, v1.1/) +
 *     contracts/mocks/. Mocks are RELOCATED to test-foundry/mocks/ (imports rewritten by
 *     relocate() + copyShipped()) so the shipped contracts/ tree is 100% audit scope.
 *
 * AUTO-PICKUP OF NEW TESTS
 *   Test selection is glob-based (testSupportGlobs) — nothing is hand-listed. A new Foundry test
 *   placed under test-foundry/ (ANY depth, but NOT test-foundry/dev/ or test-foundry/v1.1/) is
 *   shipped automatically on the next run, together with any new mock it needs (put mocks in
 *   contracts/mocks/).
 *
 * FAIL-CLOSED SCOPE GUARD
 *   computeClosure(roots, cfg, forbidden) THROWS if a shipped file's import graph reaches a
 *   forbidden path. Audit closure forbids dev+mocks+krystals+v1.1; the test closure forbids
 *   dev+krystals+v1.1 (mocks allowed). So a test importing a contracts/dev, contracts/krystals or
 *   contracts/v1.1 file ERRORS the export instead of silently shipping out-of-scope code — either
 *   re-point the test at an in-scope contract, or move it to the matching excluded test dir
 *   (test-foundry/dev/, test-foundry/v1.1/). An unrecognized external import also throws (add it
 *   to externalDeps / foundryLibs).
 *
 * DEPENDENCIES
 *   - npm deps (OpenZeppelin/Chainlink/Pyth/solady/bgd-labs): externalDeps — pinned in the exported
 *     package.json and remapped to node_modules.
 *   - forge-std: foundryLibs — VENDORED into the export (copied from vendorFrom, minus .git) so the
 *     repo is SELF-CONTAINED: `npm install && forge build && forge test` works with NO `forge
 *     install`. (Tests ship, so `forge build` compiles them and needs forge-std present.) The lib
 *     must be checked out in the monorepo — `git submodule update --init lib/forge-std` — or the
 *     export throws. Do NOT gitignore lib/ in the export (gitignore.tmpl) or the vendored lib won't ship.
 *
 * COMMON EDITS — all live in bounty.config.ts, no code changes needed
 *   - Change audit scope ............ exportGlobs / excludeGlobs
 *   - Ship / stop shipping tests .... testSupportGlobs / testSupportExcludeGlobs
 *   - Ship / edit a markdown doc .... docs (copied byte-for-byte, hash-pinned in manifest.docFiles)
 *   - Add an npm dependency ......... externalDeps
 *   - Add a Foundry lib ............. foundryLibs
 *   - Hide a contract from the address table ... addressTableExclude
 *   - Add a deployment-only row (SwapCoreImpl) / annotate a row ... addressTableInclude / addressTableNotes
 *   - Add a deployed oracle stack ... oracleStacks (the per-market named-instance deployments the
 *                                     bare-name address table can't match)
 *
 * GLOB GOTCHA
 *   globToRe()'s `**` requires an intermediate directory, so it does NOT match root-level files.
 *   ALWAYS pair "dir/*.sol" (root) WITH "dir/**\/*.sol" (nested) — see exportGlobs & testSupportGlobs.
 *
 * PROVENANCE + VERIFY
 *   Requires a clean tree (or --allow-dirty for a throwaway run). Records the monorepo HEAD commit.
 *   ONLY audit-scope files (listed/dependency) are hashed (gitBlobSha + sha256 in manifest.json.files
 *   + manifest.sha256) — copied byte-for-byte, so hashes pin back to sourceRepoCommit; auditors run
 *   ./verify.sh. Test-support files are NOT hashed (mocks relocated + test imports rewritten, so their
 *   bytes differ from source by design); they're listed by path under manifest.json.testSupportFiles.
 *   Configured docs (cfg.docs) ARE hashed (manifest.json.docFiles + manifest.sha256) — copied verbatim.
 *
 * PUBLISH LOOP
 *   One-shot:  pnpm bounty:publish                # regenerate + commit + push to kairos-v1 (bounty/publish.sh)
 *   Manual:    pnpm bounty:export                 # writes packages/bounty (clean tree required)
 *              cd ../bounty && git add -A && git commit -m "..." && git push   # → kairos-v1 (main)
 *   The output dir keeps its own .git across re-runs (prepareOutputDir preserves .git/node_modules).
 *   The output dir is gitignored in the monorepo, so a NEW checkout/worktree has no repo there —
 *   publish.sh bootstraps it automatically (init + remote add + fetch + reset onto origin/main,
 *   keeping the fresh export as the working tree). No manual first-time setup.
 *
 * PROVE IT RUNS — clone the PUBLISHED repo (not a scratch build) and run with NO manual steps:
 *   git clone git@github.com:kairosswap/kairos-v1.git kv1 && cd kv1
 *   npm install && forge build && forge test   # ~1261 tests, 0 failed (dev suites intentionally absent)
 *   (forge-std is vendored, so no `forge install`. ALWAYS test a fresh clone — a scratch build where
 *    you ran `forge install` by hand will pass even if the published repo is missing the lib.)
 *
 * Only Node built-ins are used so the script runs under ts-node with no extra deps.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { execFileSync } from "child_process";
import config, { BountyConfig, ExternalDep, FoundryLib } from "./bounty.config";

const HARDHAT_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(HARDHAT_ROOT, "..", "..");
const TEMPLATES = path.join(__dirname, "templates");

// ---------------------------------------------------------------------------
// args
// ---------------------------------------------------------------------------
interface Args {
  out: string;
  allowDirty: boolean;
  commit: boolean;
  commitMsg: string;
  generatedAt: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    out: "",
    allowDirty: false,
    commit: false,
    commitMsg: "chore: bounty export snapshot",
    generatedAt: new Date().toISOString(),
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--out") a.out = argv[++i];
    else if (t === "--allow-dirty") a.allowDirty = true;
    else if (t === "--commit") a.commit = true;
    else if (t === "-m" || t === "--message") a.commitMsg = argv[++i];
    else if (t === "--generated-at") a.generatedAt = argv[++i];
    else throw new Error(`Unknown argument: ${t}`);
  }
  // Default output: gitignored packages/bounty at the monorepo root (its own standalone repo).
  a.out = a.out ? path.resolve(a.out) : path.join(REPO_ROOT, "packages", "bounty");
  return a;
}

// ---------------------------------------------------------------------------
// glob + fs helpers
// ---------------------------------------------------------------------------
function globToRe(glob: string): RegExp {
  let re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&"); // escape regex specials, keep * and /
  re = re.replace(/\*\*/g, " "); // placeholder for **
  re = re.replace(/\*/g, "[^/]*");
  re = re.replace(/ /g, ".*");
  return new RegExp("^" + re + "$");
}
function matchesAny(rel: string, globs: string[]): boolean {
  return globs.some(g => globToRe(g).test(rel));
}
function walk(absDir: string, baseForRel: string, acc: string[] = []): string[] {
  if (!fs.existsSync(absDir)) return acc;
  for (const name of fs.readdirSync(absDir)) {
    const abs = path.join(absDir, name);
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, baseForRel, acc);
    else acc.push(path.relative(baseForRel, abs).split(path.sep).join("/"));
  }
  return acc;
}
function ensureDir(abs: string) {
  fs.mkdirSync(abs, { recursive: true });
}
/** Entries kept across re-runs: the publish repo's git history, installed deps, forge build output. */
const PRESERVE = new Set([".git", "node_modules", "out", "cache", "cache-foundry"]);
function isWithin(child: string, parent: string): boolean {
  const p = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child === parent || child.startsWith(p);
}
/** This tool's own prior outputs are marked by a manifest.json carrying our repo name. */
function isPriorExport(outDir: string, repoName: string): boolean {
  const mf = path.join(outDir, "manifest.json");
  if (!fs.existsSync(mf)) return false;
  try {
    return JSON.parse(fs.readFileSync(mf, "utf8")).repo === repoName;
  } catch {
    return false;
  }
}
/**
 * Make `out` a clean, safe target before writing:
 *  - refuse the source tree / a repo ancestor, so e.g. `--out .` can never delete real contracts/,
 *  - refuse a non-empty dir this tool didn't generate (no marker manifest), so we never clobber
 *    unrelated content,
 *  - otherwise remove ALL previously-generated content (keeping .git/node_modules/forge caches),
 *    so the snapshot is reproducible and never ships stale files.
 */
function prepareOutputDir(outDir: string, repoName: string) {
  if (isWithin(REPO_ROOT, outDir) || isWithin(outDir, HARDHAT_ROOT)) {
    throw new Error(`Refusing to export into ${outDir}: it is (or contains) the protocol source tree.`);
  }
  if (fs.existsSync(outDir)) {
    const content = fs.readdirSync(outDir).filter(n => !PRESERVE.has(n));
    if (content.length && !isPriorExport(outDir, repoName)) {
      throw new Error(
        `Refusing to write into non-empty directory ${outDir} that this tool did not generate. ` +
          `Use a fresh --out, or delete it first.`,
      );
    }
    for (const name of content) fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
  }
  ensureDir(outDir);
}
/**
 * Output path for a shipped file. Mocks move OUT of the audited `contracts/` tree into the test
 * tree (`test-foundry/mocks/`) so `contracts/` ships as 100% audit scope; everything else keeps its
 * repo-relative path. `copyShipped` rewrites imports so the relocated files still resolve.
 */
function relocate(repoRel: string): string {
  const MOCKS = "contracts/mocks/";
  return repoRel.startsWith(MOCKS) ? "test-foundry/mocks/" + repoRel.slice(MOCKS.length) : repoRel;
}

// ---------------------------------------------------------------------------
// solidity import parsing + closure
// ---------------------------------------------------------------------------
const IMPORT_RE = /import\s+(?:[^"';]*\s+from\s+)?["']([^"']+)["']\s*;/g;

function readSol(relFromHardhat: string): string {
  return fs.readFileSync(path.join(HARDHAT_ROOT, relFromHardhat), "utf8");
}
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}
function importsOf(relFromHardhat: string): string[] {
  const src = stripComments(readSol(relFromHardhat));
  const out: string[] = [];
  let m: RegExpExecArray | null;
  IMPORT_RE.lastIndex = 0;
  while ((m = IMPORT_RE.exec(src))) out.push(m[1]);
  return out;
}
function isExternal(importPath: string, cfg: BountyConfig): boolean {
  return (
    cfg.foundryLibs.some(l => importPath.startsWith(l.remapPrefix)) ||
    cfg.externalDeps.some(d => importPath.startsWith(d.remapPrefix))
  );
}

/**
 * BFS the relative-import graph from `roots`; returns every shipped file (repo-relative) plus the
 * external dep / foundry-lib remap prefixes actually used. `forbidden` are globs the closure must
 * never reach — if a shipped file's import graph hits one, the export fails closed.
 */
function computeClosure(
  roots: string[],
  cfg: BountyConfig,
  forbidden: string[],
): { all: Set<string>; usedPrefixes: Set<string>; usedLibPrefixes: Set<string> } {
  const all = new Set<string>(roots);
  const usedPrefixes = new Set<string>();
  const usedLibPrefixes = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const file = queue.shift()!;
    for (const imp of importsOf(file)) {
      if (imp.startsWith(".")) {
        const resolved = path
          .normalize(path.join(path.dirname(file), imp))
          .split(path.sep)
          .join("/");
        const abs = path.join(HARDHAT_ROOT, resolved);
        if (!fs.existsSync(abs)) {
          throw new Error(`Closure guard: ${file} imports "${imp}" -> missing file ${resolved}`);
        }
        if (matchesAny(resolved, forbidden)) {
          throw new Error(
            `Closure guard: a shipped file's import graph reaches a FORBIDDEN file ${resolved} (via ${file}). ` +
              `Adjust globs in bounty.config.ts.`,
          );
        }
        if (!all.has(resolved)) {
          all.add(resolved);
          queue.push(resolved);
        }
      } else if (isExternal(imp, cfg)) {
        const lib = cfg.foundryLibs.find(l => imp.startsWith(l.remapPrefix));
        if (lib) usedLibPrefixes.add(lib.remapPrefix);
        const dep = cfg.externalDeps.find(d => imp.startsWith(d.remapPrefix));
        if (dep) usedPrefixes.add(dep.remapPrefix);
      } else {
        throw new Error(`Closure guard: ${file} has unrecognized import "${imp}" (not relative, not a known dep)`);
      }
    }
  }
  return { all, usedPrefixes, usedLibPrefixes };
}

/**
 * Copy a shipped file to its (possibly relocated) output path, rewriting each relative import whose
 * source file OR target moved so it still resolves. Files where nothing moved are written
 * byte-for-byte identical to the monorepo source (their hashes still match `git hash-object`).
 */
function copyShipped(repoRel: string, outRoot: string) {
  const outRel = relocate(repoRel);
  const outDir = path.dirname(outRel);
  const srcDir = path.dirname(repoRel);
  const rewritten = readSol(repoRel).replace(IMPORT_RE, (stmt, imp) => {
    if (!imp.startsWith(".")) return stmt; // external import — resolved via remappings, unchanged
    const target = path.normalize(path.join(srcDir, imp)).split(path.sep).join("/");
    const targetOut = relocate(target);
    if (outRel === repoRel && targetOut === target) return stmt; // nothing moved — keep verbatim
    let rel = path.relative(outDir, targetOut).split(path.sep).join("/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    return stmt.replace(imp, rel);
  });
  const dst = path.join(outRoot, outRel);
  ensureDir(path.dirname(dst));
  fs.writeFileSync(dst, rewritten);
}

/** Recursively copy a monorepo directory into the export at the same relative path, skipping .git. */
function copyDirInto(relFromHardhat: string, outRoot: string) {
  const rec = (absDir: string) => {
    for (const name of fs.readdirSync(absDir)) {
      if (name === ".git") continue;
      const abs = path.join(absDir, name);
      if (fs.statSync(abs).isDirectory()) {
        rec(abs);
      } else {
        const rel = path.relative(HARDHAT_ROOT, abs).split(path.sep).join("/");
        const dst = path.join(outRoot, rel);
        ensureDir(path.dirname(dst));
        fs.copyFileSync(abs, dst);
      }
    }
  };
  rec(path.join(HARDHAT_ROOT, relFromHardhat));
}

// ---------------------------------------------------------------------------
// hashing + misc
// ---------------------------------------------------------------------------
function gitBlobSha(absFile: string): string {
  return execFileSync("git", ["hash-object", absFile], { encoding: "utf8" }).trim();
}
function sha256(absFile: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(absFile)).digest("hex");
}
function nsloc(relFromHardhat: string): number {
  const src = stripComments(readSol(relFromHardhat));
  return src
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0).length;
}
function depVersion(versionDir: string): string {
  const pj = path.join(REPO_ROOT, versionDir, "package.json");
  return JSON.parse(fs.readFileSync(pj, "utf8")).version;
}
function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = config;

  // 1. provenance: commit + clean tree
  const commit = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim();
  if (dirty && !args.allowDirty) {
    throw new Error("Working tree is dirty — commit/stash or pass --allow-dirty (provenance would be inaccurate).");
  }

  // 2. audit-scope listed files + test-support roots (contracts/ and test-foundry/ both walked)
  const allFiles = [
    ...walk(path.join(HARDHAT_ROOT, "contracts"), HARDHAT_ROOT),
    ...walk(path.join(HARDHAT_ROOT, "test-foundry"), HARDHAT_ROOT),
  ].filter(f => f.endsWith(".sol"));
  const listed = allFiles.filter(f => matchesAny(f, cfg.exportGlobs) && !matchesAny(f, cfg.excludeGlobs)).sort();
  if (!listed.length) throw new Error("No files matched exportGlobs — check bounty.config.ts.");
  const testRoots = allFiles
    .filter(f => matchesAny(f, cfg.testSupportGlobs) && !matchesAny(f, cfg.testSupportExcludeGlobs))
    .sort();

  // 2b. literal (non-glob) exportGlobs must each resolve to a shipped file — catches typos,
  //     moved/renamed files, or a path that is also caught by excludeGlobs.
  const listedSet0 = new Set(listed);
  const missing = cfg.exportGlobs.filter(g => !/[*]/.test(g)).filter(g => !listedSet0.has(g.split(path.sep).join("/")));
  if (missing.length) {
    throw new Error(
      `exportGlobs lists ${missing.length} path(s) that did not resolve to a shipped file ` +
        `(typo, moved file, or also matched by excludeGlobs):\n  ${missing.join("\n  ")}`,
    );
  }

  // 3. compile closures — audit scope (strict: must never reach dev/mocks/krystals) and
  //    test-support (runnable tests + mocks; may reach mocks, but never dev/krystals).
  const audit = computeClosure(listed, cfg, cfg.excludeGlobs);
  const listedSet = new Set(listed);
  const dependencies = [...audit.all].filter(f => !listedSet.has(f)).sort();

  // Test closure must never reach dev/krystals/v1.1 NOR anything testSupportExcludeGlobs drops
  // (e.g. test-foundry/dev/**) — otherwise an in-scope test importing an excluded file would
  // re-ship it. v1.1 is listed here as well as in excludeGlobs: excludeGlobs alone only drops it
  // from AUDIT scope, and a shipped test importing a v1.1 contract would drag the source back in
  // as test-support. Fail closed instead, so a test left behind is a loud error, not a silent leak.
  const TEST_FORBIDDEN = [
    "contracts/dev/**",
    "contracts/krystals/**",
    "contracts/v1.1/**",
    ...cfg.testSupportExcludeGlobs,
  ];
  const test = computeClosure(testRoots, cfg, TEST_FORBIDDEN);
  const testSupport = [...test.all].filter(f => !audit.all.has(f)).sort();

  const shipped = new Set<string>([...audit.all, ...testSupport]);
  // Union across BOTH closures — an external dep / Foundry lib imported by audit-scope code must
  // still get its remapping + install step, not only ones reached via tests.
  const usedPrefixes = new Set<string>([...audit.usedPrefixes, ...test.usedPrefixes]);
  const usedLibPrefixes = new Set<string>([...audit.usedLibPrefixes, ...test.usedLibPrefixes]);
  const usedDeps = cfg.externalDeps.filter(d => usedPrefixes.has(d.remapPrefix));
  const usedLibs = cfg.foundryLibs.filter(l => usedLibPrefixes.has(l.remapPrefix));

  // 4. prepare a clean, safe output dir (guards source tree; wipes stale generated files)
  prepareOutputDir(args.out, cfg.repoName);

  // 5. copy contracts + tests; mocks relocate to test-foundry/mocks/ with imports rewritten so
  //    the audited contracts/ tree is 100% in-scope (audit files copied byte-for-byte).
  for (const f of shipped) copyShipped(f, args.out);

  // 5b. VENDOR the Foundry libs used (forge-std) into the export (minus .git) so it is
  //     self-contained — `npm install && forge build` works with NO `forge install`.
  for (const l of usedLibs) {
    const srcAbs = path.join(HARDHAT_ROOT, l.vendorFrom);
    if (!fs.existsSync(path.join(srcAbs, "src"))) {
      throw new Error(
        `Foundry lib "${l.remapPrefix}" not vendored: ${l.vendorFrom}/src is missing. ` +
          `Run \`git submodule update --init ${l.vendorFrom}\` in the monorepo first.`,
      );
    }
    copyDirInto(l.vendorFrom, args.out);
  }

  // 5c. copy the configured docs byte-for-byte to the same relative path (intra-doc links keep
  //     working). Fail closed on a missing doc — a silently absent SCOPE_ASSUMPTIONS/LICENSE is
  //     worse than a broken export.
  for (const d of cfg.docs) {
    const abs = path.join(HARDHAT_ROOT, d.path);
    if (!fs.existsSync(abs)) {
      throw new Error(`Doc "${d.path}" (bounty.config.ts docs[]) not found at ${abs}.`);
    }
    const dst = path.join(args.out, d.path);
    ensureDir(path.dirname(dst));
    fs.copyFileSync(abs, dst);
  }

  // 6. build scaffold (remappings from used npm deps + vendored Foundry libs)
  const remaps = [...usedDeps.map(d => d.standaloneRemap), ...usedLibs.map(l => l.standaloneRemap)];
  const remapLines = remaps.map(r => `    "${r}",`).join("\n");
  writeTemplate("foundry.toml.tmpl", path.join(args.out, "foundry.toml"), { remappings: remapLines });
  fs.writeFileSync(path.join(args.out, "remappings.txt"), remaps.join("\n") + "\n");
  fs.copyFileSync(path.join(TEMPLATES, "gitignore.tmpl"), path.join(args.out, ".gitignore"));
  // GitHub Actions CI for the published repo: verify hashes, then build + run the Foundry suite
  // on every push/PR to main — proves the snapshot stays runnable without a manual fresh-clone check.
  const wfDir = path.join(args.out, ".github", "workflows");
  ensureDir(wfDir);
  fs.copyFileSync(path.join(TEMPLATES, "ci.yml.tmpl"), path.join(wfDir, "ci.yml"));
  writePackageJson(args, cfg, usedDeps);

  // 7. manifest + hashes. Only AUDIT-SCOPE files (listed | dependency) are hashed: they are copied
  //    byte-for-byte, so their gitBlobSha/sha256 pin back to `sourceRepoCommit`. Test-support files
  //    are NOT hashed — mocks are relocated and tests have their imports rewritten, so their bytes
  //    intentionally differ from the monorepo; a hash would be a false provenance signal. They are
  //    still enumerated (by shipped path) under `testSupportFiles`.
  const fileEntries = [
    ...listed.map(f => ({ f, source: "listed" })),
    ...dependencies.map(f => ({ f, source: "dependency" })),
  ].map(({ f, source }) => {
    const abs = path.join(args.out, f);
    return { path: f, source, nsloc: nsloc(f), gitBlobSha: gitBlobSha(abs), sha256: sha256(abs) };
  });
  const testSupportFiles = testSupport.map(f => relocate(f)).sort();
  // Docs are copied byte-for-byte (step 5c), so they hash-pin back to the source commit exactly
  // like audit-scope files. They get their own manifest key — they are documentation, not scope.
  const docEntries = cfg.docs.map(d => {
    const abs = path.join(args.out, d.path);
    return { path: d.path, note: d.note, gitBlobSha: gitBlobSha(abs), sha256: sha256(abs) };
  });
  const manifest = {
    repo: cfg.repoName,
    sourceRepoCommit: commit,
    generatedAt: args.generatedAt,
    counts: {
      listed: listed.length,
      dependencies: dependencies.length,
      testSupport: testSupport.length,
      docs: docEntries.length,
    },
    files: fileEntries,
    testSupportFiles,
    docFiles: docEntries,
  };
  fs.writeFileSync(path.join(args.out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

  // 7b. sha256sum-format checksum file + verify.sh so auditors can reproduce the audit-scope
  //     hashes independently (recompute each file's SHA-256 and diff against these values).
  //     Shipped docs are included — they are byte-for-byte copies, so the same check applies.
  fs.writeFileSync(
    path.join(args.out, "manifest.sha256"),
    [...fileEntries, ...docEntries].map(e => `${e.sha256}  ${e.path}`).join("\n") + "\n",
  );
  fs.copyFileSync(path.join(TEMPLATES, "verify.sh.tmpl"), path.join(args.out, "verify.sh"));
  fs.chmodSync(path.join(args.out, "verify.sh"), 0o755);

  // 8. README
  renderReadme(args, cfg, { commit, listed, dependencies, testSupport, fileEntries, usedLibs });

  // 9. optional local commit (never pushes)
  if (args.commit) {
    execFileSync("git", ["-C", args.out, "init", "-q"], { stdio: "inherit" });
    execFileSync("git", ["-C", args.out, "add", "-A"]);
    execFileSync("git", ["-C", args.out, "commit", "-q", "-m", args.commitMsg]);
  }

  // summary
  console.log(`\nBounty export written to ${args.out}`);
  console.log(`  source commit : ${shortSha(commit)}${dirty ? " (DIRTY)" : ""}`);
  console.log(`  listed        : ${listed.length} files (audit scope)`);
  console.log(`  dependencies  : ${dependencies.length} files (pulled in to compile)`);
  console.log(`  test-support  : ${testSupport.length} files (tests + mocks — runnable suite, not audit scope)`);
  console.log(`  docs          : ${cfg.docs.length} files (shipped verbatim, hash-pinned)`);
  console.log(`  deps pinned   : ${usedDeps.map(d => d.npmPackage).join(", ") || "(none)"}`);
  console.log(
    `  forge libs    : ${usedLibs.map(l => `${l.remapPrefix}${l.version} (vendored)`).join(", ") || "(none)"}`,
  );
  console.log(`\nVerify hashes:  cd ${args.out} && ./verify.sh`);
  // Self-contained: forge-std is vendored, so no `forge install` is needed.
  console.log(`Build & test:   cd ${args.out} && npm install && forge build && forge test`);
  if (!args.commit)
    console.log(
      `Publish:        pnpm bounty:publish   # commits + pushes to kairos-v1; auto-inits ${args.out} on first run`,
    );
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------
function writeTemplate(tmplName: string, outPath: string, vars: Record<string, string>) {
  let s = fs.readFileSync(path.join(TEMPLATES, tmplName), "utf8");
  for (const [k, v] of Object.entries(vars)) s = s.split(`{{${k}}}`).join(v);
  fs.writeFileSync(outPath, s);
}

function writePackageJson(args: Args, cfg: BountyConfig, usedDeps: ExternalDep[]) {
  const dependencies: Record<string, string> = {};
  for (const d of usedDeps) dependencies[d.npmPackage] = depVersion(d.versionDir);
  const pkg = {
    name: cfg.repoName,
    version: "0.0.0",
    private: true,
    license: "BUSL-1.1", // matches the shipped LICENSE file (bounty.config.ts docs[])
    description: cfg.description,
    scripts: {
      compile: "forge build", // compile all Solidity (deps already installed)
      build: "npm install && forge build", // fresh setup: install deps, then compile
      test: "forge test", // run the Foundry suite (unit + fuzz + invariant + stress)
      verify: "bash verify.sh", // check every audit-scope file against manifest.sha256
      all: "npm install && forge build && forge test && bash verify.sh", // one-shot: everything
    },
    dependencies,
  };
  fs.writeFileSync(path.join(args.out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}

interface DocCtx {
  commit: string;
  listed: string[];
  dependencies: string[];
  testSupport: string[];
  usedLibs: FoundryLib[];
  fileEntries: { path: string; source: string; nsloc: number; gitBlobSha: string; sha256: string }[];
}

function renderReadme(args: Args, cfg: BountyConfig, ctx: DocCtx) {
  // The file table lists AUDIT SCOPE only (listed + dependency); the full test-support set is
  // large and enumerated in manifest.json. Every file (incl. test-support) is still hash-pinned there.
  const fileTable =
    "| File | Source | nSLOC | gitBlobSha | sha256 |\n|---|---|---|---|---|\n" +
    ctx.fileEntries
      .filter(e => e.source !== "test-support")
      .map(e => `| \`${e.path}\` | ${e.source} | ${e.nsloc} | \`${e.gitBlobSha}\` | \`${e.sha256.slice(0, 16)}…\` |`)
      .join("\n");
  const addressTable = buildAddressTable(cfg, ctx.listed);
  const oracleStacks = buildOracleStacks(cfg);
  const vendoredLibs = ctx.usedLibs.map(l => `${l.remapPrefix.replace(/\/$/, "")} ${l.version}`).join(", ");
  const docsList = cfg.docs.map(d => `- [\`${d.path}\`](./${d.path}) — ${d.note}`).join("\n");

  writeTemplate("README.md.tmpl", path.join(args.out, "README.md"), {
    repoName: cfg.repoName,
    description: cfg.description,
    commit: ctx.commit,
    generatedAt: args.generatedAt,
    listedCount: String(ctx.listed.length),
    depCount: String(ctx.dependencies.length),
    testSupportCount: String(ctx.testSupport.length),
    vendoredLibs,
    fileTable,
    addressTable,
    oracleStacks,
    docsList,
  });
}

function buildAddressTable(cfg: BountyConfig, listed: string[]): string {
  const listedNames = new Set(listed.map(f => path.basename(f, ".sol")));
  const perNet: Record<string, Record<string, string>> = {};
  const found = new Set<string>();
  for (const net of cfg.addressNetworks) {
    perNet[net] = {};
    const dir = path.join(HARDHAT_ROOT, "deployments", net);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const name = path.basename(file, ".json");
      if (!listedNames.has(name) && !cfg.addressTableInclude.includes(name)) continue;
      if (cfg.addressTableExclude.includes(name)) continue;
      try {
        const addr = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).address;
        if (addr) {
          perNet[net][name] = addr;
          found.add(name);
        }
      } catch {
        /* skip unreadable */
      }
    }
  }
  if (!found.size) return "_No deployed addresses recorded on the configured networks._";
  const names = [...found].sort();
  const header = `| Contract | ${cfg.addressNetworks.join(" | ")} |\n|---|${cfg.addressNetworks.map(() => "---").join("|")}|`;
  const rows = names.map(n => {
    const note = cfg.addressTableNotes[n] ? ` (${cfg.addressTableNotes[n]})` : "";
    return `| \`${n}\`${note} | ${cfg.addressNetworks.map(net => (perNet[net][n] ? `\`${perNet[net][n]}\`` : "—")).join(" | ")} |`;
  });
  return [header, ...rows].join("\n");
}

/** Address of a specific named deployment on a network, or null if absent/unreadable. */
function deploymentAddress(net: string, deployment: string): string | null {
  const p = path.join(HARDHAT_ROOT, "deployments", net, deployment + ".json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")).address || null;
  } catch {
    return null;
  }
}

/** Render each configured oracle stack as its own role → contract → per-network-address table.
 *  These are the suffixed instance deployments the plain address table cannot match by bare name. */
function buildOracleStacks(cfg: BountyConfig): string {
  if (!cfg.oracleStacks.length) return "";
  const nets = cfg.addressNetworks;
  const blocks = cfg.oracleStacks.map(stack => {
    const header = `| Role | Contract | ${nets.join(" | ")} |\n|---|---|${nets.map(() => "---").join("|")}|`;
    const rows = stack.entries.map(e => {
      const cells = nets.map(net => {
        const a = deploymentAddress(net, e.deployment);
        return a ? `\`${a}\`` : "—";
      });
      return `| ${e.role} | \`${e.contract}\` | ${cells.join(" | ")} |`;
    });
    const note = stack.note ? `\n${stack.note}\n` : "";
    return `#### ${stack.title}\n${note}\n${[header, ...rows].join("\n")}`;
  });
  return blocks.join("\n\n");
}

try {
  main();
} catch (e: any) {
  console.error(`\nbounty export failed: ${e.message}`);
  process.exit(1);
}
