/**
 * Agent toolset (§4) — the seven tools, each a clean input/output contract.
 *
 * These are the capabilities the plan-execute engine composes. Some are model-
 * facing (query_findings supplies recon context); the sandbox tools (fork,
 * write_and_run_poc, check_invariant) are the deterministic ground-truth arm.
 * All target source is fetched here and fenced as untrusted data before it ever
 * reaches a prompt (§2.8).
 */

import fs from "node:fs";
import path from "node:path";
import type { Finding, FuzzResult, PocResult, StaticFinding, Target, ToolCoverage } from "../types";
import type { KnowledgeBase } from "../knowledge/kb";
import type { ValidationSandbox, ForkHandle } from "../sandbox/sandbox";
import { isSlitherAvailable, runSlither } from "../sandbox/slither";
import { defaultFuzzers, type FuzzOptions } from "../sandbox/fuzzing";
import { isForgeAvailable } from "../sandbox/forge";
import { wrapUntrusted, type SanitizedBlob } from "../safety/sanitize";
import { log } from "../logger";

export interface ResolvedCode {
  name: string;
  path: string;
  /** Fenced, injection-isolated source safe to embed in a prompt. */
  fenced: SanitizedBlob;
  found: boolean;
}

export interface AgentToolsDeps {
  contractsDir: string;
  /** The Foundry/hardhat project root — where slither/forge/echidna/medusa run. */
  hardhatDir: string;
  kb: KnowledgeBase;
  sandbox: ValidationSandbox;
  recordFinding: (f: Finding) => void;
  /** Review scope globs (relative to hardhatDir). Drives which sources are fenced
   *  as the review surface. Empty include = everything under contracts/. */
  scope?: { includeGlobs: string[]; excludeGlobs: string[] };
}

/** Compile a simple path glob to a RegExp: a double-star matches across path
 *  separators; a single star matches within one path segment. */
function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const rx = esc.split("**").map(part => part.replace(/\*/g, "[^/]*")).join(".*");
  return new RegExp(`^${rx}$`);
}

export function matchAnyGlob(rel: string, globs: string[]): boolean {
  return globs.some(g => globToRegExp(g).test(rel));
}

export class AgentTools {
  constructor(private readonly deps: AgentToolsDeps) {}

  /** The Solidity source root — where a navigation-capable model reads contracts. */
  get contractsDir(): string {
    return this.deps.contractsDir;
  }

  /**
   * The ONLY basis for permanently skipping a hypothesis/finding: COMMITTED test
   * coverage. A run outcome (a PoC that failed or didn't compile) is never grounds
   * to skip — the tool may simply have failed to prove a real bug. Instead, when a
   * finding is fixed-with-a-test or a PoC shows it has no impact, that test is
   * committed to `test-foundry/` carrying a marker:
   *
   *     // VIPER-COVERED: <hypothesis-or-finding-id>   [optional note]
   *
   * This scans every committed test for those markers and returns the covered ids.
   * A hypothesis whose id is covered is skipped; nothing else is.
   */
  committedCoverage(): Set<string> {
    const testDir = path.join(this.deps.hardhatDir, "test-foundry");
    const ids = new Set<string>();
    const re = /VIPER-COVERED\s*[:=]\s*([A-Za-z0-9_-]+)/g;
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith(".sol")) {
          try {
            for (const m of fs.readFileSync(full, "utf8").matchAll(re)) {
              if (!m[1]) continue;
              // A marker may carry the finding id (VIP-<hash>) or the raw hypothesis
              // id (<hash>). Store BOTH forms so the skip check (which uses the raw
              // hypothesis id) matches either — finding.id === `VIP-${hypothesis.id}`.
              ids.add(m[1]);
              ids.add(m[1].replace(/^VIP-/, ""));
            }
          } catch {
            /* skip unreadable */
          }
        }
      }
    };
    walk(testDir);
    return ids;
  }

  /**
   * resolve_and_read_code — address|path → source (proxies resolved conceptually),
   * fenced as untrusted. For the skeleton this reads own-contract source from the
   * hardhat package by contract name or repo-relative path.
   */
  resolveAndReadCode(nameOrPath: string): ResolvedCode {
    const file = this.locateSource(nameOrPath);
    if (!file) {
      return {
        name: nameOrPath,
        path: "",
        fenced: wrapUntrusted(nameOrPath, "// source not found in scope"),
        found: false,
      };
    }
    const raw = fs.readFileSync(file, "utf8");
    return {
      name: path.basename(file, ".sol"),
      path: file,
      fenced: wrapUntrusted(path.relative(this.deps.contractsDir, file), raw),
      found: true,
    };
  }

  /**
   * Fence the ENTIRE in-scope contract tree as the review surface. The target's
   * explicit contracts come FIRST (priority/emphasis for the model), followed by
   * every other in-scope `.sol` under contractsDir — so the review covers all of
   * `contracts/` minus the excludeGlobs (dev/mocks/krystals), not a hand-listed set,
   * and stays correct as new contracts are added. In navigate mode the model also
   * reads the tree itself; this guarantees the stuffed (API-provider) path sees it all.
   */
  readTargetSources(target: Target): ResolvedCode[] {
    const explicit = target.contracts.map(c => this.resolveAndReadCode(c.implementation ?? c.addressOrPath ?? c.name));
    const seen = new Set(explicit.filter(r => r.found).map(r => r.path));
    const rest = this.readAllInScopeSources().filter(r => !seen.has(r.path));
    return [...explicit, ...rest];
  }

  /** Every in-scope Solidity source under contractsDir: the whole tree minus
   *  excludeGlobs; includeGlobs, when non-empty, restrict to matches. */
  readAllInScopeSources(): ResolvedCode[] {
    const scope = this.deps.scope ?? { includeGlobs: [], excludeGlobs: [] };
    const out: ResolvedCode[] = [];
    // Containment root (resolved through any symlinks in the repo path itself), so a
    // planted symlink INSIDE the tree can't escape it. A malicious repo could add
    // `contracts/evil.sol -> /etc/passwd` to exfiltrate host files into the prompt;
    // we never follow symlinks AND re-check the real path stays under the root.
    let realBase: string;
    try {
      realBase = fs.realpathSync(this.deps.contractsDir);
    } catch {
      realBase = this.deps.contractsDir;
    }
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        // Never follow symlinks — a symlinked file OR directory could point outside
        // contractsDir. isSymbolicLink() reflects the link itself (lstat semantics).
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
          continue;
        }
        if (!e.name.endsWith(".sol")) continue;
        // Defense in depth: the resolved real path must stay under the real root.
        let real: string;
        try {
          real = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (real !== realBase && !real.startsWith(realBase + path.sep)) continue;
        const rel = path.relative(this.deps.hardhatDir, full).split(path.sep).join("/");
        if (scope.includeGlobs.length && !matchAnyGlob(rel, scope.includeGlobs)) continue;
        if (matchAnyGlob(rel, scope.excludeGlobs)) continue;
        out.push({
          name: path.basename(full, ".sol"),
          path: full,
          fenced: wrapUntrusted(rel, fs.readFileSync(full, "utf8")),
          found: true,
        });
      }
    };
    walk(this.deps.contractsDir);
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  /**
   * read_state — ABI-guided state reads at a block. In FORK mode this is a real
   * eth_call via the sandbox fork; in the harness/skeleton it is a documented
   * placeholder the PoC performs inline instead.
   */
  readState(_address: string, _block: number | "latest"): { supported: boolean; note: string } {
    return {
      supported: this.deps.sandbox.forgeAvailable,
      note: this.deps.sandbox.forgeAvailable
        ? "Perform state reads inside the PoC via staticcall + abi.decode (Market/SwapPosition positional getters overflow the stack)."
        : "read_state requires the Foundry toolchain; unavailable in this environment.",
    };
  }

  /** fork — an ephemeral fork/harness handle at the target block. */
  fork(target: Target): ForkHandle {
    return this.deps.sandbox.fork(target.block, target.chainId);
  }

  /** write_and_run_poc — the ground-truth arbiter. */
  writeAndRunPoc(source: string, contractName: string, testFn?: string): Promise<PocResult> {
    return this.deps.sandbox.writeAndRunPoc(source, contractName, testFn);
  }

  /** check_invariant — predicate_id → pass/fail + witness, via a negation PoC. */
  checkInvariant(predicateId: string, source: string, contractName: string): Promise<PocResult> {
    return this.deps.sandbox.checkInvariant(predicateId, source, contractName);
  }

  /** query_findings — analogous findings (internal history + Solodit MCP). */
  queryFindings(query: string, limit = 5): Promise<Finding[]> {
    return this.deps.kb.queryFindings(query, limit);
  }

  /** record_finding — persist a validated finding. */
  recordFinding(f: Finding): void {
    log.info("record_finding", { id: f.id, class: f.class, severity: f.severity });
    this.deps.recordFinding(f);
  }

  /**
   * run_static_analysis — Slither as a recon CONTEXT signal (§1, §4). Not a
   * finding source; a prior that points the agent at suspicious code. Empty when
   * Slither is unavailable.
   */
  async runStaticAnalysis(): Promise<StaticFinding[]> {
    if (!(await isSlitherAvailable(this.deps.hardhatDir))) {
      log.warn("slither unavailable — recon runs without static-analysis signals");
      return [];
    }
    try {
      // Slither compiles against the shared hardhatDir — serialize with the forge lock
      // so concurrent model runs don't race on the build cache.
      const findings = await this.deps.sandbox.runExclusive(() => runSlither({ cwd: this.deps.hardhatDir }));
      log.info("static analysis", { signals: findings.length });
      return findings;
    } catch (err) {
      // Slither is an OPTIONAL recon prior, not a gate — recon proceeds without
      // it. It commonly fails on a LOCAL hybrid hardhat+foundry checkout (a Slither
      // remapping bug: `Context.sol` exists in both out/ and artifacts/, so it
      // can't disambiguate) and runs cleanly in CI's single-build-system env — so
      // this is EXPECTED locally, not a defect. Kept as a warn, not an error.
      log.warn("Slither skipped locally (expected) — runs in CI; static analysis is an optional recon prior, review proceeds", {
        why: "known Slither bug on hybrid hardhat+foundry checkouts (duplicate Context.sol); CI uses a clean build layout",
        reason: (String(err).split("\n")[0] ?? "").slice(0, 200),
      });
      return [];
    }
  }

  /**
   * run_fuzz_campaign — a deep property-fuzz pass (Foundry invariants amplified;
   * Echidna/Medusa when harnesses exist). Failures are execution-grounded seeds
   * the engine turns into minimized, priced PoCs.
   */
  async runFuzzCampaign(opts: Omit<FuzzOptions, "hardhatDir">): Promise<FuzzResult[]> {
    const results: FuzzResult[] = [];
    for (const fuzzer of defaultFuzzers()) {
      try {
        // Each fuzzer invokes Foundry/Echidna/Medusa against the shared hardhatDir —
        // hold the toolchain lock so concurrent model runs can't corrupt the cache.
        results.push(await this.deps.sandbox.runExclusive(() => fuzzer.run({ ...opts, hardhatDir: this.deps.hardhatDir })));
      } catch (err) {
        log.warn("fuzzer failed", { tool: fuzzer.tool, error: String(err) });
      }
    }
    return results;
  }

  /** Which security tools are present this run — for the audit-report coverage appendix. */
  async toolCoverage(): Promise<ToolCoverage> {
    const dir = this.deps.hardhatDir;
    const fuzzers = defaultFuzzers();
    const echidna = fuzzers.find(f => f.tool === "echidna");
    const medusa = fuzzers.find(f => f.tool === "medusa");
    const [forge, slither, echidnaOk, medusaOk] = await Promise.all([
      isForgeAvailable(dir),
      isSlitherAvailable(dir),
      echidna ? echidna.available(dir) : Promise.resolve(false),
      medusa ? medusa.available(dir) : Promise.resolve(false),
    ]);
    return { forge, slither, echidna: echidnaOk, medusa: medusaOk, halmos: false };
  }

  private locateSource(nameOrPath: string): string | null {
    const dir = this.deps.contractsDir;
    const root = path.resolve(dir);
    // Containment: target-supplied paths are untrusted. Resolve relative to the
    // contracts dir (never as an absolute path) and reject anything that escapes
    // it via `..` — so a malicious/compromised target spec can't read arbitrary
    // files (e.g. ../../.env, /etc/passwd) and leak them into a prompt.
    const rel = nameOrPath.replace(/@.*$/, "");
    const direct = path.resolve(root, rel);
    if (
      (direct === root || direct.startsWith(root + path.sep)) &&
      direct.endsWith(".sol") &&
      fs.existsSync(direct)
    ) {
      return direct;
    }
    // By bare contract name → <Name>.sol somewhere under contracts/ (findFile is
    // already scoped to `root`, so it cannot escape).
    const bare = path.basename(rel).replace(/\.sol$/, "");
    return bare ? findFile(root, `${bare}.sol`) : null;
  }
}

function findFile(root: string, fileName: string): string | null {
  let match: string | null = null;
  const walk = (d: string): void => {
    if (match) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (match) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === fileName) match = full;
    }
  };
  walk(root);
  return match;
}
