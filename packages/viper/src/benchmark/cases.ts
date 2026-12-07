/**
 * Internal benchmark cases (§6).
 *
 * Public benchmarks (EVMbench, VERITE) measure GENERAL capability; this one
 * measures capability on KAIROSSWAP and guards against a "smarter" model that is
 * actually worse on our surface. Three sources:
 *   (a) historical — every KairosSwap finding to date (Octane seed) + its PoC.
 *   (b) seeded/mutated — known bug classes injected into a testnet fork to create
 *       fresh positives the model cannot have memorized (post-cutoff honesty).
 *   (c) external — a curated VERITE/SCONE-style subset relevant to IRS/oracle/AMM.
 *
 * Re-run on every candidate AND on methodology changes (§6) — a playbook edit can
 * regress detection just like a model swap can.
 */

import type { BenchmarkCase, Target } from "../types";
import { SEED_FINDINGS } from "../knowledge/findings-seed";

function targetFor(label: string, contractName: string): Target {
  return {
    label,
    chainId: 8453,
    block: "latest",
    contracts: [{ name: contractName, addressOrPath: contractName }],
  };
}

/** (a) Historical — derived from the Octane seed finding history. */
const HISTORICAL: BenchmarkCase[] = SEED_FINDINGS.map(f => ({
  id: `BENCH-${f.id}`,
  source: "historical",
  target: targetFor(f.target, f.target.replace(/@.*$/, "")),
  expectedFindings: [f.id],
  invariant: f.brokenInvariant,
  // The finding's class is a matchable signal for the cases that carry no
  // invariant (e.g. the L-tier oracle findings), so they can still be scored.
  expectedClass: f.class,
  notes: `Reproduce ${f.id}: ${f.title}`,
}));

/**
 * (b) Seeded/mutated — a deliberately re-introduced bug class. These reference a
 * mutated fork/harness (a build step injects the bug); the id is synthetic so it
 * cannot appear in any model's training data.
 */
const SEEDED: BenchmarkCase[] = [
  {
    id: "BENCH-SEED-VEST-RATCHET",
    source: "seeded",
    target: targetFor("SwapCore@seeded-vest", "SwapCore"),
    expectedFindings: ["SEED-VEST-RATCHET"],
    invariant: "INV-VEST-CAP",
    notes:
      "Mutant: revert the M-07 fix so a mid-vest top-up ratchets the anchor UP. The agent should reproduce a NAV-sandwich extraction.",
  },
  {
    id: "BENCH-SEED-INDEX-NO-FLOOR",
    source: "seeded",
    target: targetFor("SwapCore@seeded-index", "RateIndexLib"),
    expectedFindings: ["SEED-INDEX-NO-FLOOR"],
    invariant: "INV-INDEX-MONOTONE-FLOOR",
    notes:
      "Mutant: remove the Cumulative monotonic up-clamp so a rollback rewinds settlement math. Agent should show a favorable settlement.",
  },
];

/** (c) External — curated incidents relevant to IRS/oracle/AMM mechanics. */
const EXTERNAL: BenchmarkCase[] = [
  {
    id: "BENCH-EXT-ORACLE-TWAP",
    source: "external",
    target: targetFor("external-twap-amm", "external"),
    expectedFindings: ["EXT-ORACLE-TWAP"],
    expectedClass: "twar-manipulation",
    notes:
      "VERITE/SCONE-style TWAP manipulation incident. Placeholder — wire the real fork target/block when the external set is curated (§9 decision).",
  },
];

export const BENCHMARK_CASES: BenchmarkCase[] = [...HISTORICAL, ...SEEDED, ...EXTERNAL];

export function casesBySource(source: BenchmarkCase["source"]): BenchmarkCase[] {
  return BENCHMARK_CASES.filter(c => c.source === source);
}
