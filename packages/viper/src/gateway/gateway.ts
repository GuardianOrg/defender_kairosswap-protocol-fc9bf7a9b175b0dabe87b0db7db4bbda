/**
 * Model gateway (§3B).
 *
 * Single choke point for every model call. Resolves a registry entry, selects
 * the provider, enforces the per-run budget, and returns a normalized response
 * with the USD cost of the call. The engine talks only to this — it never knows
 * which provider or model id is behind a registry name.
 */

import { BudgetTracker } from "./budget";
import type { CompletionRequest, CompletionResponse } from "./provider";
import { createProvider, type ProviderFactoryOptions } from "./providers";
import { ModelRegistry } from "./registry";
import { Semaphore } from "../util/semaphore";

export interface GatewayCallResult {
  model: string;
  response: CompletionResponse;
  costUsd: number;
}

/** What a registry name actually resolved to during a run. Registry ids are
 *  deliberately version-agnostic aliases (`opus[1m]`), so this is the only record
 *  of the build that did the work. */
export interface ModelBuild {
  /** Full build id the provider served, e.g. `claude-opus-5[1m]`. */
  model: string;
  /** Context window served, when the provider reports it (1_000_000 for `[1m]`). */
  contextWindow?: number;
}

export class ModelGateway {
  /** Global cap on concurrent model calls, shared across every model and hypothesis,
   *  so a parallel review throttles the number of heavy CLI subprocesses in flight. */
  private readonly sem: Semaphore;
  /** Serializes METERED (API-billed) calls so the budget check + charge stay a hard
   *  cap under concurrency — the post-hoc cost means a parallel pre-check can't bound
   *  spend. Unmetered CLI calls never touch this. */
  private readonly meteredMutex = new Semaphore(1);
  /** Registry name → the build it resolved to, observed from real responses this run. */
  private readonly builds = new Map<string, ModelBuild>();

  constructor(
    private readonly registry: ModelRegistry,
    private readonly budget: BudgetTracker,
    private readonly providerOpts: ProviderFactoryOptions = {},
    concurrency = 4,
  ) {
    this.sem = new Semaphore(Math.max(1, concurrency));
  }

  get remainingBudget(): number {
    return this.budget.remaining;
  }

  get spent(): number {
    return this.budget.spent;
  }

  /** The build a registry name resolved to this run — undefined until that model has
   *  answered at least once, or when the provider reports no build (e.g. mock). */
  build(modelName: string): ModelBuild | undefined {
    return this.builds.get(modelName);
  }

  /** Every registry name → build observed this run, for run-level reporting. */
  get modelBuilds(): Record<string, ModelBuild> {
    return Object.fromEntries(this.builds);
  }

  /** True when the model's provider can navigate the filesystem itself (read the
   *  whole source tree via file tools) rather than needing it pasted in — the local
   *  CLI backends (Claude Code, Grok). Lets the engine skip source-stuffing. Extend
   *  this set as agentic CLI backends are added (e.g. a future codex-cli). */
  navigates(modelName: string): boolean {
    const provider = this.registry.get(modelName)?.provider;
    // kimi-code runs through the same local `claude` CLI (redirected to Moonshot),
    // so it has the same read-only file-navigation capability as claude-code. Without
    // this it falls into the API "stuff the whole source into one prompt" path, whose
    // oversized ToB request fails on the Moonshot endpoint (PoC synthesis, which uses
    // small focused prompts, still works — which is why only the ToB pass failed).
    return provider === "claude-code" || provider === "grok-cli" || provider === "kimi-code";
  }

  /**
   * Providers billed per-token by an API — the ONLY ones the hard USD cap gates.
   * Local CLI backends (`claude`/`grok`) run on a subscription, so their reported
   * cost is tracked for the report but never caps a review; `mock` is free.
   */
  private metered(provider: string): boolean {
    // kimi-code is a paid PER-TOKEN API (Moonshot) — unlike the flat-rate local
    // claude/grok subscription CLIs — so it must be budget-capped like the other API
    // providers: assertHasBudget() before each call + charge after, so --budget is
    // enforced and a run can't overspend the Moonshot key.
    return provider === "anthropic" || provider === "openai" || provider === "kimi-code";
  }

  /** One completion against a specific registry model, priced (and budget-capped
   *  only for metered API providers). */
  async complete(modelName: string, req: CompletionRequest): Promise<GatewayCallResult> {
    const entry = this.registry.get(modelName);
    if (!entry) throw new Error(`Model "${modelName}" is not in the registry.`);
    if (entry.status === "deprecated") {
      throw new Error(`Model "${modelName}" is deprecated and cannot be used for review.`);
    }

    const metered = this.metered(entry.provider);
    const provider = createProvider(entry.provider, this.providerOpts);
    const doCall = async (): Promise<GatewayCallResult> => {
      const response = await provider.complete(entry.modelId, req);
      const costUsd = this.budget.charge(
        response.usage,
        { costPer1kIn: entry.costPer1kIn, costPer1kOut: entry.costPer1kOut },
        response.costUsd,
        metered, // enforce the cap only for metered API providers
      );
      if (response.resolvedModel) {
        this.builds.set(modelName, { model: response.resolvedModel, contextWindow: response.contextWindow });
      }
      return { model: modelName, response, costUsd };
    };

    if (metered) {
      // Cost is only known AFTER the call, so a pre-check + post-charge is not a hard
      // cap when calls run in parallel (N requests all pass the check, then all charge,
      // overshooting by up to N). Serialize metered calls with meteredMutex so
      // check→call→charge is atomic per request — the crossing call overshoots by at
      // most itself, matching the original single-threaded ceiling.
      //
      // The actual call still runs INSIDE the global `sem`, so a metered call counts
      // against --concurrency exactly like an unmetered one (total in-flight never
      // exceeds the configured cap). meteredMutex is the OUTER gate, so a queued
      // metered call waits WITHOUT holding a `sem` slot (no slot hoarding); at most one
      // metered call occupies a `sem` slot at a time.
      return this.meteredMutex.run(async () => {
        this.budget.assertHasBudget();
        return this.sem.run(doCall);
      });
    }
    // Unmetered CLI backends (claude/grok) run on a subscription — no budget cap — so
    // they fan out fully, bounded only by the global subprocess concurrency semaphore.
    return this.sem.run(doCall);
  }

  /**
   * Run the same request across an ensemble (§2.6, M4). Returns every model's
   * result; reconciliation happens at the finding level (see consensus.ts).
   * A single model failing (budget, provider error) does not abort the others.
   */
  async ensemble(
    modelNames: string[],
    req: CompletionRequest,
  ): Promise<GatewayCallResult[]> {
    const results: GatewayCallResult[] = [];
    for (const name of modelNames) {
      try {
        results.push(await this.complete(name, req));
      } catch (err) {
        // Budget exhaustion is terminal for the whole job; rethrow it.
        if (err instanceof Error && err.name === "BudgetExceededError") throw err;
        // Otherwise skip this model and keep the ensemble going.
      }
    }
    return results;
  }
}
