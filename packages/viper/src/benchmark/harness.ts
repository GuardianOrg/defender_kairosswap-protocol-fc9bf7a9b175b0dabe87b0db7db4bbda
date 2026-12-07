/**
 * Model-eval harness + promotion gate (§3F, §5).
 *
 * Scores a model on the internal benchmark (detection, FP, iters-to-PoC, $ cost)
 * and applies the registry's promotion policy: promote a candidate to production
 * reviewer only if it beats the incumbent on detection with no precision
 * regression, within cost budget (§5.3). Promotion is expected to trigger a
 * back-catalog re-run, wired by the orchestrator (§5.4).
 *
 * The harness is decoupled from job assembly: the caller injects a `CaseRunner`
 * that knows how to run one benchmark case for one model (gateway, sandbox,
 * engine). The harness only scores and gates.
 */

import type { BenchmarkCase, CandidateFinding, Finding, ModelScores } from "../types";
import type { ModelRegistry, PromotionDecision } from "../gateway/registry";
import { BENCHMARK_CASES } from "./cases";
import { log } from "../logger";

export interface CaseRunOutcome {
  findings: Finding[];
  candidates: CandidateFinding[];
  usdSpent: number;
}

export type CaseRunner = (model: string, testCase: BenchmarkCase) => Promise<CaseRunOutcome>;

/** Did the run detect what the case expected? Matches on the broken invariant. */
/** Does a finding match what the case expects? A matchable signal is required —
 *  the broken invariant or the attack class. A case with neither is never auto-
 *  scored as detected (conservative: no credit for an unrelated finding). */
function findingMatchesCase(testCase: BenchmarkCase, f: Finding): boolean {
  if (testCase.invariant && f.brokenInvariant === testCase.invariant) return true;
  if (testCase.expectedClass && f.class === testCase.expectedClass) return true;
  return false;
}

function caseDetected(testCase: BenchmarkCase, findings: Finding[]): boolean {
  if (!testCase.invariant && !testCase.expectedClass) return false; // no matchable signal
  return findings.some(f => findingMatchesCase(testCase, f));
}

export class BenchmarkHarness {
  constructor(
    private readonly registry: ModelRegistry,
    private readonly cases: BenchmarkCase[] = BENCHMARK_CASES,
  ) {}

  async scoreModel(model: string, run: CaseRunner): Promise<ModelScores> {
    let detected = 0;
    let totalValidated = 0;
    let falsePositives = 0;
    let iterSum = 0;
    let iterCount = 0;
    let usd = 0;

    for (const testCase of this.cases) {
      let outcome: CaseRunOutcome;
      try {
        outcome = await run(model, testCase);
      } catch (err) {
        log.warn("benchmark case failed", { case: testCase.id, error: String(err) });
        continue;
      }
      usd += outcome.usdSpent;

      if (caseDetected(testCase, outcome.findings)) detected += 1;

      for (const f of outcome.findings) {
        totalValidated += 1;
        // A validated finding that doesn't match the case's expected signal is a
        // false positive — counted consistently whether or not the case defines
        // an invariant, so the promotion gate isn't biased toward noisy output.
        if (!findingMatchesCase(testCase, f)) falsePositives += 1;
      }
      for (const c of outcome.candidates) {
        iterSum += c.iterations;
        iterCount += 1;
      }
    }

    const n = this.cases.length || 1;
    const scores: ModelScores = {
      detection: detected / n,
      fp: totalValidated > 0 ? falsePositives / totalValidated : 0,
      iters: iterCount > 0 ? iterSum / iterCount : 0,
      cost: usd / n,
    };
    this.registry.recordScores(model, scores);
    log.info("benchmark scored", { model, ...scores });
    return scores;
  }

  /** Benchmark a candidate and apply the promotion gate. Caller persists + re-runs. */
  async benchmarkAndGate(
    model: string,
    run: CaseRunner,
    at: string,
  ): Promise<{ scores: ModelScores; decision: PromotionDecision }> {
    const scores = await this.scoreModel(model, run);
    const decision = this.registry.evaluatePromotion(model);
    if (decision.promote) {
      this.registry.promote(model, at);
      log.info("model PROMOTED", { model, reason: decision.reason });
    } else {
      log.info("model not promoted", { model, reason: decision.reason });
    }
    return { scores, decision };
  }
}
