/**
 * Per-run token/USD budget enforcement (§2.9, §3H).
 *
 * Agentic exploit search is expensive (a zero-day discovery cost ~$3.5k in one
 * Anthropic/MATS result). Every model call debits this tracker; once the cap is
 * reached, the next call throws `BudgetExceededError` and the job aborts. The
 * cap is a HARD ceiling, not advisory.
 */

import type { TokenUsage } from "./provider";

export class BudgetExceededError extends Error {
  constructor(
    public readonly spentUsd: number,
    public readonly capUsd: number,
  ) {
    super(`Budget cap reached: spent $${spentUsd.toFixed(4)} of $${capUsd.toFixed(2)}`);
    this.name = "BudgetExceededError";
  }
}

export interface CostRate {
  costPer1kIn: number;
  costPer1kOut: number;
}

export class BudgetTracker {
  // Metered (API) spend is the ONLY thing the cap gates. Unmetered CLI spend is
  // tracked separately for the report but never counts toward the cap — otherwise a
  // large uncapped Claude/Grok run could wrongly block a later OpenAI/Anthropic call.
  private meteredUsd = 0;
  private unmeteredUsd = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(private readonly capUsd: number) {}

  /** Guard before an expensive METERED call — throws if the metered budget is spent. */
  assertHasBudget(): void {
    if (this.meteredUsd >= this.capUsd) {
      throw new BudgetExceededError(this.meteredUsd, this.capUsd);
    }
  }

  /**
   * Record spend from a completed call. `explicitCostUsd` (e.g. the Claude Code
   * CLI's total_cost_usd) is used verbatim when provided, instead of estimating
   * from tokens × rate. `enforce` = this is a metered API call: it counts toward the
   * cap and throws past it. Unmetered (subscription CLI) spend is tracked for the
   * report only and never affects the cap.
   */
  charge(usage: TokenUsage, rate: CostRate, explicitCostUsd?: number, enforce = true): number {
    const estimated =
      (usage.inputTokens / 1000) * rate.costPer1kIn +
      (usage.outputTokens / 1000) * rate.costPer1kOut;
    // Trust a provider-reported cost only if it's a finite, non-negative number.
    // A NaN or negative value (malformed CLI JSON, provider bug) would make the
    // counter NaN or shrink it, silently disabling the cap — fall back to estimate.
    const usable = explicitCostUsd !== undefined && Number.isFinite(explicitCostUsd) && explicitCostUsd >= 0;
    const cost = usable ? (explicitCostUsd as number) : estimated;
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
    if (enforce) {
      this.meteredUsd += cost;
      if (this.meteredUsd > this.capUsd) {
        throw new BudgetExceededError(this.meteredUsd, this.capUsd);
      }
    } else {
      this.unmeteredUsd += cost;
    }
    return cost;
  }

  /** Total spend (metered + unmetered) — for the report/verdict display. */
  get spent(): number {
    return this.meteredUsd + this.unmeteredUsd;
  }

  /** Remaining METERED headroom against the cap. */
  get remaining(): number {
    return Math.max(0, this.capUsd - this.meteredUsd);
  }

  snapshot(): { spentUsd: number; meteredUsd: number; unmeteredUsd: number; capUsd: number; inputTokens: number; outputTokens: number } {
    return {
      spentUsd: this.spent,
      meteredUsd: this.meteredUsd,
      unmeteredUsd: this.unmeteredUsd,
      capUsd: this.capUsd,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    };
  }
}
