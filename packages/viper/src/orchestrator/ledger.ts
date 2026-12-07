/**
 * Hypothesis ledger (cross-run coverage memory).
 *
 * Hypotheses are regenerated fresh and nondeterministically every run, so without
 * memory the engine re-treads the same attack ideas and re-checks the same ground.
 * This ledger persists every explored hypothesis by its stable `hashId`, with the
 * outcome of pursuing it. Two uses:
 *   1. Feed already-explored-and-unvalidated ideas back into the hypothesize prompt
 *      as a "don't repeat these" list, so the limited hypothesis budget spends on
 *      NEW surface.
 *   2. Report coverage ("N distinct attack ideas explored across M runs").
 *
 * Validated hypotheses are NOT suppressed here — those became findings and are
 * deduped by the finding store; the ledger only steers away from dead ends.
 */

import fs from "node:fs";
import path from "node:path";

/**
 * Outcome of pursuing a hypothesis.
 *  - validated            : a PoC compiled, ran, and proved it.
 *  - failed               : a PoC compiled AND ran but the exploit assertion didn't hold.
 *  - not-economically-real: ran, but priced out (no positive net value).
 *  - inconclusive         : the PoC never compiled/ran (tool/model couldn't BUILD it),
 *                           or the pursuit errored. This is NOT evidence the bug is
 *                           absent, so it must NOT become an avoid-list dead-end —
 *                           the hypothesis should be RETRIED on a later run.
 */
export type HypothesisOutcome = "validated" | "failed" | "not-economically-real" | "inconclusive";

export interface LedgerEntry {
  /** hashId(`${target}:${class}:${title}`) — same id the engine assigns a hypothesis. */
  id: string;
  target: string;
  class: string;
  title: string;
  outcome: HypothesisOutcome;
  /** Last model that pursued it. */
  model: string;
  firstSeen: string;
  lastSeen: string;
  /** How many times this idea has been pursued across runs. */
  attempts: number;
}

/** Rank outcomes by how much they tell us; `record` keeps the higher-ranked one. */
const OUTCOME_RANK: Record<HypothesisOutcome, number> = {
  inconclusive: 0,
  "not-economically-real": 1,
  failed: 1,
  validated: 2,
};
function mostInformative(a: HypothesisOutcome, b: HypothesisOutcome): HypothesisOutcome {
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a;
}

export class HypothesisLedger {
  private entries: Map<string, LedgerEntry>;

  private constructor(entries: LedgerEntry[]) {
    this.entries = new Map(entries.map(e => [e.id, e]));
  }

  static load(dataDir: string): HypothesisLedger {
    const file = path.join(dataDir, "hypotheses.json");
    if (!fs.existsSync(file)) return new HypothesisLedger([]);
    try {
      return new HypothesisLedger(JSON.parse(fs.readFileSync(file, "utf8")) as LedgerEntry[]);
    } catch {
      return new HypothesisLedger([]);
    }
  }

  save(dataDir: string): void {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, "hypotheses.json"), JSON.stringify([...this.entries.values()], null, 2));
  }

  all(): LedgerEntry[] {
    return [...this.entries.values()];
  }

  // NOTE: there is intentionally NO run-outcome avoid-list. Per the skip policy, a
  // failed/inconclusive PoC never suppresses future exploration — the ONLY permanent
  // skip is committed test coverage (scanned via tools.committedCoverage). The ledger
  // only informs coverage stats + class diversification below.

  /** Record the outcome of pursuing a hypothesis (idempotent per id; bumps attempts). */
  record(
    hyp: { id: string; class: string; title: string },
    target: string,
    model: string,
    outcome: HypothesisOutcome,
    atIso: string,
  ): void {
    const prior = this.entries.get(hyp.id);
    if (prior) {
      // Keep the MOST-INFORMATIVE outcome across runs: a validated result is final,
      // and an actually-explored result (failed / not-economically-real) must not be
      // downgraded back to `inconclusive` by a later build failure.
      prior.outcome = mostInformative(prior.outcome, outcome);
      prior.model = model;
      prior.lastSeen = atIso;
      prior.attempts += 1;
    } else {
      this.entries.set(hyp.id, {
        id: hyp.id,
        target,
        class: hyp.class,
        title: hyp.title,
        outcome,
        model,
        firstSeen: atIso,
        lastSeen: atIso,
        attempts: 1,
      });
    }
  }

  /** Per-attack-class exploration for a target (for prioritization + the report grid). */
  classCoverage(target: string): Record<string, { attempts: number; validated: number }> {
    const out: Record<string, { attempts: number; validated: number }> = {};
    for (const e of this.all()) {
      if (e.target !== target) continue;
      const c = (out[e.class] ??= { attempts: 0, validated: 0 });
      c.attempts += e.attempts;
      if (e.outcome === "validated") c.validated += 1;
    }
    return out;
  }

  /** The `k` attack classes with the LEAST exploration for a target — fed to the
   *  hypothesize prompt so successive runs diversify instead of re-mining the same
   *  few classes. Classes never tried (0 attempts) sort first. */
  underExploredClasses(target: string, allClasses: readonly string[], k = 4): string[] {
    const cov = this.classCoverage(target);
    return [...allClasses]
      .sort((a, b) => (cov[a]?.attempts ?? 0) - (cov[b]?.attempts ?? 0))
      .slice(0, k);
  }

  /** Coverage summary for the report. `deadEnds` = actually explored (PoC compiled
   *  + ran) and disproven; `inconclusive` = attempted but the PoC never built/ran
   *  (will be retried, NOT skipped). */
  coverage(target: string): { distinct: number; validated: number; deadEnds: number; inconclusive: number } {
    const forTarget = this.all().filter(e => e.target === target);
    return {
      distinct: forTarget.length,
      validated: forTarget.filter(e => e.outcome === "validated").length,
      deadEnds: forTarget.filter(e => e.outcome === "failed" || e.outcome === "not-economically-real").length,
      inconclusive: forTarget.filter(e => e.outcome === "inconclusive").length,
    };
  }
}
