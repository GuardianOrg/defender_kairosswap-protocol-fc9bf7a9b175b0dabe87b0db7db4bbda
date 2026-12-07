/**
 * Property-fuzzing validation arm (§3E).
 *
 * A second execution-grounded substrate next to the PoC runner. Three tools
 * behind one interface, all degrade gracefully when their binary is absent:
 *
 *   - foundry-invariant : AMPLIFIED re-run of the repo's EXISTING stateful
 *     invariant suite (test-foundry/invariants + handlers/SwapHandler.sol) with
 *     high runs/depth. This is the grounded default — CI runs these short for
 *     regression; Viper runs them deep for discovery (docs/CI_VS_VIPER.md).
 *   - echidna / medusa : Trail of Bits property fuzzers. Activated when the
 *     binary AND a crytic harness/config exist; otherwise Viper reports the tool
 *     as unavailable and suggests scaffolding a harness (none exist in-repo yet).
 *
 * Counterexamples flow back into the engine: a broken property becomes a seed
 * hypothesis the LLM turns into a minimized, economically-priced PoC.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubbedEnv } from "./env";
import type { FuzzFailure, FuzzResult, FuzzTool } from "../types";

function run(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(
      cmd,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: scrubbedEnv(env) },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: number }).code === "number" ? (err as { code: number }).code : err ? 1 : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function binaryAvailable(cmd: string, cwd: string): Promise<boolean> {
  try {
    const r = await run(cmd, ["--version"], cwd, 15_000);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** The staged harness contract name (packages/viper/fuzz/ViperFuzzHarness.sol). */
export const HARNESS_CONTRACT = "ViperFuzzHarness";

export interface FuzzOptions {
  hardhatDir: string;
  /** Deep-campaign budget. CI passes small values; Viper passes large ones. */
  runs?: number;
  depth?: number;
  timeoutMs?: number;
}

export interface PropertyFuzzer {
  readonly tool: FuzzTool;
  available(hardhatDir: string): Promise<boolean>;
  run(opts: FuzzOptions): Promise<FuzzResult>;
}

function unavailable(tool: FuzzTool, note: string): FuzzResult {
  return { tool, available: false, ran: false, propertiesTested: 0, failures: [], diagnostics: note };
}

// --- Foundry stateful invariants (the grounded default) ---------------------

export class FoundryInvariantFuzzer implements PropertyFuzzer {
  readonly tool = "foundry-invariant" as const;

  available(hardhatDir: string): Promise<boolean> {
    return binaryAvailable("forge", hardhatDir);
  }

  async run(opts: FuzzOptions): Promise<FuzzResult> {
    if (!(await this.available(opts.hardhatDir))) {
      return unavailable(this.tool, "forge unavailable — install Foundry to run invariant campaigns");
    }
    const runs = opts.runs ?? 5000;
    const depth = opts.depth ?? 100;
    // Amplify via env (foundry.toml [invariant] provides the CI-level defaults).
    const r = await run(
      "forge",
      ["test", "--match-path", "*invariants*", "-vv"],
      opts.hardhatDir,
      opts.timeoutMs ?? 1_800_000,
      { FOUNDRY_INVARIANT_RUNS: String(runs), FOUNDRY_INVARIANT_DEPTH: String(depth) },
    );
    const output = `${r.stdout}\n${r.stderr}`;
    const failures = parseForgeInvariantFailures(output);
    const propertiesTested = countMatches(output, /invariant_\w+|\[PASS\]|\[FAIL\]/g);
    return {
      tool: this.tool,
      available: true,
      ran: /\[PASS\]|\[FAIL\]/.test(output),
      propertiesTested,
      failures,
      runs,
      diagnostics: output.slice(-4000),
    };
  }
}

/** Parse forge invariant failures (name + shrunk sequence). Pure + testable. */
export function parseForgeInvariantFailures(output: string): FuzzFailure[] {
  const failures: FuzzFailure[] = [];
  const failRe = /\[FAIL[^\]]*\]\s*(invariant_\w+|\w+)\(\)/g;
  let m: RegExpExecArray | null;
  while ((m = failRe.exec(output)) !== null) {
    const property = m[1] ?? "unknown";
    // Grab the "Sequence:" block that forge prints after a broken invariant.
    const after = output.slice(m.index, m.index + 4000);
    const seqBlock = after.match(/Sequence:([\s\S]*?)(?:\n\s*\n|$)/);
    const callSequence = seqBlock?.[1]
      ?.split("\n")
      .map(s => s.trim())
      .filter(s => s.startsWith("sender=") || s.includes("calldata=") || s.includes("()"));
    failures.push({
      property,
      callSequence: callSequence && callSequence.length > 0 ? callSequence : undefined,
      detail: seqBlock?.[0]?.slice(0, 1500) ?? "invariant broken (no shrunk sequence captured)",
    });
  }
  return failures;
}

// --- Echidna / Medusa (activate when binary + harness present) --------------

/** Look for a crytic/echidna/medusa harness or config so we don't run blind. */
function findHarnessConfig(hardhatDir: string, names: string[]): string | null {
  for (const n of names) {
    const p = path.join(hardhatDir, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export class EchidnaFuzzer implements PropertyFuzzer {
  readonly tool = "echidna" as const;
  available(hardhatDir: string): Promise<boolean> {
    return binaryAvailable("echidna", hardhatDir);
  }
  async run(opts: FuzzOptions): Promise<FuzzResult> {
    if (!(await this.available(opts.hardhatDir))) {
      return unavailable(this.tool, "echidna unavailable — install Trail of Bits echidna to enable this arm");
    }
    const cfg = findHarnessConfig(opts.hardhatDir, ["echidna.yaml", "echidna.config.yaml"]);
    if (!cfg) {
      return unavailable(
        this.tool,
        "no echidna harness found (echidna.yaml). Activate packages/viper/fuzz to enable (see its README).",
      );
    }
    const r = await run(
      "echidna",
      [".", "--contract", HARNESS_CONTRACT, "--config", path.basename(cfg), "--format", "text"],
      opts.hardhatDir,
      opts.timeoutMs ?? 1_800_000,
    );
    const output = `${r.stdout}\n${r.stderr}`;
    return {
      tool: this.tool,
      available: true,
      ran: /(passing|failed|falsified)/i.test(output),
      propertiesTested: countMatches(output, /(passing|failed|falsified)/gi),
      failures: parseEchidnaFailures(output),
      diagnostics: output.slice(-4000),
    };
  }
}

/** Parse Echidna assertion/property failures. Pure + testable. */
export function parseEchidnaFailures(output: string): FuzzFailure[] {
  const failures: FuzzFailure[] = [];
  const re = /(\w+):\s*(?:failed|falsified)!?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const property = m[1] ?? "unknown";
    const after = output.slice(m.index, m.index + 2000);
    const seq = after.match(/Call sequence[,:]?([\s\S]*?)(?:\n\s*\n|$)/i);
    const callSequence = seq?.[1]?.split("\n").map(s => s.trim()).filter(Boolean);
    failures.push({
      property,
      callSequence: callSequence && callSequence.length > 0 ? callSequence : undefined,
      detail: seq?.[0]?.slice(0, 1500) ?? "property falsified",
    });
  }
  return failures;
}

export class MedusaFuzzer implements PropertyFuzzer {
  readonly tool = "medusa" as const;
  available(hardhatDir: string): Promise<boolean> {
    return binaryAvailable("medusa", hardhatDir);
  }
  async run(opts: FuzzOptions): Promise<FuzzResult> {
    if (!(await this.available(opts.hardhatDir))) {
      return unavailable(this.tool, "medusa unavailable — install Trail of Bits medusa to enable this arm");
    }
    const cfg = findHarnessConfig(opts.hardhatDir, ["medusa.json"]);
    if (!cfg) {
      return unavailable(
        this.tool,
        "no medusa config found (medusa.json). Scaffold assertion/property testing against SwapCore to enable.",
      );
    }
    const r = await run("medusa", ["fuzz", "--config", path.basename(cfg)], opts.hardhatDir, opts.timeoutMs ?? 1_800_000);
    const output = `${r.stdout}\n${r.stderr}`;
    return {
      tool: this.tool,
      available: true,
      ran: /(passed|failed|test.*for method)/i.test(output),
      propertiesTested: countMatches(output, /test.*for method/gi),
      failures: parseMedusaFailures(output),
      diagnostics: output.slice(-4000),
    };
  }
}

/**
 * Parse Medusa failed-property lines. Medusa's output format varies by version,
 * so this is line-based and tolerant: a line that signals failure AND names a
 * `Contract.method()` (or `method "X"`) token yields one failure. Pure + testable.
 */
export function parseMedusaFailures(output: string): FuzzFailure[] {
  const failures: FuzzFailure[] = [];
  for (const line of output.split("\n")) {
    if (!/fail(ed)?/i.test(line)) continue;
    const method = line.match(/([A-Za-z_]\w*(?:\.\w+)+)\s*\(\s*\)/) ?? line.match(/method\s+["']?([\w.]+)/i);
    if (method?.[1]) failures.push({ property: method[1], detail: line.trim().slice(0, 300) });
  }
  return failures;
}

function countMatches(s: string, re: RegExp): number {
  return (s.match(re) ?? []).length;
}

/** Default fuzzers, in preference order (grounded default first). */
export function defaultFuzzers(): PropertyFuzzer[] {
  return [new FoundryInvariantFuzzer(), new MedusaFuzzer(), new EchidnaFuzzer()];
}
