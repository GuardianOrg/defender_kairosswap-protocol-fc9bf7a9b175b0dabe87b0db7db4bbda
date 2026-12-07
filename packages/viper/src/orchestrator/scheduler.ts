/**
 * Orchestrator / scheduler (§3A, §5, §7-frequency).
 *
 * Detection value decays fast with latency (A1: ~86–89% success at immediate
 * detection, ~6–21% after a week), so reviews run weekly minimum and on events:
 * deploy, param change, dependency bump, and — the headline — NEW-MODEL-AVAILABLE.
 *
 * The actual cron/webhook wiring is environment-specific (the pi5 runs the
 * scheduler; heavy review jobs run in the cloud, §9). This module owns the
 * decision logic: what to enqueue on each trigger, and the model-upgrade workflow
 * (§5): detect → benchmark → gate → back-catalog re-run → record.
 */

import type { ReviewResult, Target, TriggerKind } from "../types";
import type { ReviewRunner } from "./job";
import { makeJob } from "./job";
import type { BenchmarkHarness } from "../benchmark/harness";
import type { ModelRegistry } from "../gateway/registry";
import { BENCHMARK_CASES } from "../benchmark/cases";
import { log } from "../logger";

/** Weekly deep review — Mondays 09:00 UTC. Event triggers fire out-of-band. */
export const WEEKLY_CRON = "0 9 * * 1";

export interface TriggerEvent {
  kind: TriggerKind;
  /** Targets to review. For new-model, the back-catalog is used automatically. */
  targets?: Target[];
  /** For new-model events: the candidate registry name. */
  model?: string;
}

export interface BackCatalogResult {
  model: string;
  promoted: boolean;
  reason: string;
  /** Findings newly surfaced by the promoted model that prior models missed. */
  newlySurfaced: ReviewResult[];
}

export class Scheduler {
  constructor(
    private readonly runner: ReviewRunner,
    private readonly harness: BenchmarkHarness,
    private readonly registry: ModelRegistry,
    private readonly dataDir: string,
  ) {}

  /** Model set for a normal review: the promoted set, strongest-first. */
  private productionModelSet(): string[] {
    const promoted = this.registry.promoted();
    // Cost as a rough capability proxy: costlier ≈ stronger → put it first so the
    // strongest model leads on cross-contract hypotheses (§4).
    return promoted.sort((a, b) => b.costPer1kOut - a.costPer1kOut).map(m => m.name);
  }

  async handleTrigger(event: TriggerEvent): Promise<ReviewResult[]> {
    log.info("trigger", { kind: event.kind, targets: event.targets?.length ?? 0 });
    if (event.kind === "new-model") {
      if (!event.model) throw new Error("new-model trigger requires a model name");
      const bc = await this.onNewModel(event.model);
      return bc.newlySurfaced;
    }

    const targets = event.targets ?? [];
    const modelSet = this.productionModelSet();
    const results: ReviewResult[] = [];
    for (const target of targets) {
      const job = makeJob(event.kind, target, modelSet);
      results.push(await this.runner.runJob(job));
    }
    return results;
  }

  /**
   * Model-upgrade workflow (§5). Benchmark → gate → on promotion, re-run the full
   * back-catalog against the new model and page on anything new. "A bug the prior
   * model missed may now surface — this is the entire point of 'as new models come
   * out.'"
   */
  async onNewModel(model: string): Promise<BackCatalogResult> {
    const at = new Date().toISOString();
    log.info("new-model detected — benchmarking candidate", { model });

    const { decision } = await this.harness.benchmarkAndGate(model, this.runner.caseRunner(), at);
    this.registry.save(this.dataDir);

    if (!decision.promote) {
      log.info("candidate not promoted — no back-catalog re-run", { model, reason: decision.reason });
      return { model, promoted: false, reason: decision.reason, newlySurfaced: [] };
    }

    // Back-catalog re-run against the newly-promoted model alone, to attribute
    // any newly-surfaced finding to it (capability provenance, §5.5).
    log.info("PROMOTED — re-running back-catalog against new model", { model });
    const targets = uniqueTargets();
    const newlySurfaced: ReviewResult[] = [];
    for (const target of targets) {
      const job = makeJob("new-model", target, [model]);
      const result = await this.runner.runJob(job);
      if (result.newOrChanged.length > 0) newlySurfaced.push(result);
    }
    return { model, promoted: true, reason: decision.reason, newlySurfaced };
  }
}

/** The distinct targets across the benchmark back-catalog. */
function uniqueTargets(): Target[] {
  const byLabel = new Map<string, Target>();
  for (const c of BENCHMARK_CASES) {
    if (!byLabel.has(c.target.label)) byLabel.set(c.target.label, c.target);
  }
  return [...byLabel.values()];
}
