/**
 * Slither static analysis — a CHEAP CONTEXT SIGNAL for recon (§1, §4).
 *
 * Trail of Bits' Slither is fast and deterministic. Per the build plan it is
 * NEVER the deliverable — it is a prior fed to the agent's hypothesize phase to
 * point attention at reentrancy, arbitrary-send, uninitialized-state, etc. The
 * agent still has to prove any real issue with an executed PoC.
 *
 * Two consumers, two modes (see docs/CI_VS_VIPER.md):
 *   - CI  : gate on NEW high/medium vs a committed baseline (deterministic).
 *   - Viper: the full firehose (incl. low/info) as recon context.
 *
 * This module is the Viper-side reader. Availability is detected; when Slither is
 * absent it returns an empty signal set rather than failing the run.
 */

import { execFile } from "node:child_process";
import { scrubbedEnv } from "./env";
import type { StaticFinding, ToolConfidence, ToolImpact } from "../types";

function run(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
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

// The invocation CI proves works (see .github/workflows/security.yaml): the
// `slither` Foundry profile skips contracts/dev (experimental @chainlink oracles
// that break Slither's path resolution), and filter-paths drops deps/mocks. Bare
// `slither .` is more failure-prone — notably on a hybrid hardhat+foundry repo
// where duplicate build artifacts confuse Slither's remapping resolver.
const SLITHER_FOUNDRY_PROFILE = "slither";
const SLITHER_FILTER_PATHS = "node_modules|test-foundry|lib/forge-std|contracts/dev|contracts/mocks";

export async function isSlitherAvailable(cwd: string): Promise<boolean> {
  try {
    const r = await run("slither", ["--version"], cwd, 15_000);
    return r.code === 0;
  } catch {
    return false;
  }
}

const IMPACT_MAP: Record<string, ToolImpact> = {
  High: "high",
  Medium: "medium",
  Low: "low",
  Informational: "informational",
  Optimization: "optimization",
};
const CONF_MAP: Record<string, ToolConfidence> = { High: "high", Medium: "medium", Low: "low" };

interface SlitherElement {
  source_mapping?: { filename_relative?: string; filename_short?: string; lines?: number[] };
}
interface SlitherDetector {
  check: string;
  impact: string;
  confidence: string;
  description: string;
  elements?: SlitherElement[];
}

/**
 * True when `stdout` is a well-formed Slither JSON report (`--json -` shape:
 * `{ success, error, results: { detectors } }`). Used to tell a genuine
 * "no findings" run from a crash that produced no report — a crash must NOT be
 * read as a clean result.
 */
export function isSlitherReport(json: string): boolean {
  try {
    const doc = JSON.parse(json) as { success?: unknown; results?: { detectors?: unknown } };
    return (
      doc != null &&
      typeof doc === "object" &&
      doc.success === true &&
      doc.results != null &&
      Array.isArray(doc.results.detectors)
    );
  } catch {
    return false;
  }
}

/** Parse `slither --json -` output into normalized StaticFindings. Pure + testable. */
export function parseSlitherJson(json: string): StaticFinding[] {
  let doc: { results?: { detectors?: SlitherDetector[] } };
  try {
    doc = JSON.parse(json) as typeof doc;
  } catch {
    return [];
  }
  const detectors = doc.results?.detectors ?? [];
  return detectors.map(d => ({
    check: d.check,
    impact: IMPACT_MAP[d.impact] ?? "informational",
    confidence: CONF_MAP[d.confidence] ?? "low",
    description: (d.description ?? "").trim().slice(0, 1000),
    locations: (d.elements ?? [])
      .map(e => ({
        file: e.source_mapping?.filename_relative ?? e.source_mapping?.filename_short ?? "",
        lines: e.source_mapping?.lines ?? [],
      }))
      .filter(l => l.file),
    tool: "slither" as const,
  }));
}

export interface SlitherRunOptions {
  /** Directory to run Slither in (the Foundry/hardhat project root). */
  cwd: string;
  timeoutMs?: number;
  /** Only return findings at/above this impact (default "low" — keep info out of context). */
  minImpact?: ToolImpact;
}

const IMPACT_RANK: Record<ToolImpact, number> = { high: 5, medium: 4, low: 3, informational: 2, optimization: 1 };

/**
 * Run Slither and return normalized findings for recon context. Slither exits
 * non-zero when it finds issues, so the exit code alone is not a failure signal.
 * What we DO require is a well-formed JSON report: if Slither crashes (failed
 * compile/analyze) it prints no valid report, and treating that as "no findings"
 * would silently hide a coverage gap. So a run that produced no parseable report
 * THROWS — the caller decides how to surface it (log + empty), rather than
 * mistaking a crash for a clean result.
 */
export async function runSlither(opts: SlitherRunOptions): Promise<StaticFinding[]> {
  const min = opts.minImpact ?? "low";
  // `--json -` writes the report to stdout; `--fail-none` so exit code reflects
  // execution, not detector hits (we read the JSON regardless). Profile + filter
  // mirror CI so recon gets the same signals CI gates on.
  const r = await run(
    "slither",
    [".", "--json", "-", "--fail-none", "--filter-paths", SLITHER_FILTER_PATHS],
    opts.cwd,
    opts.timeoutMs ?? 300_000,
    { FOUNDRY_PROFILE: SLITHER_FOUNDRY_PROFILE },
  );
  if (!isSlitherReport(r.stdout)) {
    throw new Error(
      `slither produced no valid report (exit ${r.code}) — treating as an analysis failure, not a clean run:\n` +
        (r.stderr || r.stdout).slice(-800),
    );
  }
  const findings = parseSlitherJson(r.stdout);
  return findings.filter(f => IMPACT_RANK[f.impact] >= IMPACT_RANK[min]);
}

/** Compact rendering of static signals for embedding in the hypothesize prompt. */
export function renderStaticSignals(findings: StaticFinding[], limit = 25): string {
  if (findings.length === 0) return "(no static-analysis signals available)";
  const ranked = [...findings].sort((a, b) => IMPACT_RANK[b.impact] - IMPACT_RANK[a.impact]).slice(0, limit);
  const lines = ranked.map(f => {
    const loc = f.locations[0];
    const where = loc ? ` @ ${loc.file}:${loc.lines[0] ?? "?"}` : "";
    return `- [${f.impact}/${f.confidence}] ${f.check}${where}: ${f.description.split("\n")[0]}`;
  });
  const omitted = findings.length - ranked.length;
  return lines.join("\n") + (omitted > 0 ? `\n… and ${omitted} more (lower impact)` : "");
}
