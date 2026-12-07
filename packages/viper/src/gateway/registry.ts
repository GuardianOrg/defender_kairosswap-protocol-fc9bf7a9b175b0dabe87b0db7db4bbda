/**
 * Model registry (§3B, §5).
 *
 * The registry is the heart of "the model is a swappable component". It owns the
 * set of available models, their per-model eval scores and cost, and their
 * lifecycle status (candidate → promoted → deprecated). Adding a model is a
 * registry row + credentials — never a rebuild.
 *
 * Promotion policy (§5.3): a candidate is promoted to production reviewer only
 * if it beats the incumbent on detection with no precision regression, within
 * cost budget. Promotion is expected to trigger a back-catalog re-run (§5.4),
 * wired by the orchestrator.
 */

import fs from "node:fs";
import path from "node:path";
import type { ModelRegistryEntry, ModelScores } from "../types";

/** Seed registry: the swappable set at launch (§9 — Vincent to confirm tiers). */
export const SEED_REGISTRY: ModelRegistryEntry[] = [
  {
    name: "mock",
    provider: "mock",
    modelId: "mock-1",
    contextWindow: 200_000,
    costPer1kIn: 0,
    costPer1kOut: 0,
    status: "promoted",
    findingsFirstCaught: [],
  },
  // Local Claude Code CLI — no API key, uses your subscription (cost reported by
  // the CLI itself; the per-1k rates below are only a fallback estimate).
  //
  // MODEL IDS ARE VERSION-AGNOSTIC ALIASES WITH THE 1M SUFFIX — `opus[1m]`, not
  // `claude-opus-5[1m]`. The CLI resolves the alias to the newest build of that
  // tier, so a new Opus needs no registry edit, and `[1m]` pins the 1M-context
  // variant that `contextWindow` below claims (the bare alias serves the smaller
  // default window — Viper fences whole contract trees into a prompt, so the big
  // window is the point). The build that actually served each call is captured at
  // runtime from the CLI's `modelUsage` and stamped onto findings/reports, so
  // provenance stays exact even though the id here is a moving target.
  {
    name: "claude-code-sonnet",
    provider: "claude-code",
    modelId: "sonnet[1m]", // → claude-sonnet-5[1m] today
    contextWindow: 1_000_000,
    costPer1kIn: 0.003,
    costPer1kOut: 0.015,
    status: "candidate",
    findingsFirstCaught: [],
  },
  // Default local reviewer (`--claude` / no flag). Opus is the strongest at the
  // cross-contract / economic attacks where KairosSwap's real risk lives.
  {
    name: "claude-code-opus",
    provider: "claude-code",
    modelId: "opus[1m]", // → claude-opus-5[1m] today; follows the newest Opus
    contextWindow: 1_000_000,
    costPer1kIn: 0.005,
    costPer1kOut: 0.025,
    status: "promoted",
    findingsFirstCaught: [],
  },
  // Claude Fable 5 — Anthropic's most capable model; best for the cross-contract
  // / economic attacks where KairosSwap's real risk lives (build plan §4).
  {
    name: "claude-code-fable",
    provider: "claude-code",
    modelId: "claude-fable-5",
    contextWindow: 1_000_000,
    costPer1kIn: 0.01,
    costPer1kOut: 0.05,
    status: "candidate",
    findingsFirstCaught: [],
  },
  // Kimi K3 (Moonshot) via the Claude Code CLI redirected at Moonshot's
  // Anthropic-compatible endpoint (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN).
  // Named "kimi3" so runs/reports/ledger attribute findings to Kimi, not Claude.
  // Needs VIPER_KIMI_API_KEY (or ANTHROPIC_AUTH_TOKEN); model override VIPER_KIMI_MODEL.
  // Rates are fallback estimates — the CLI reports authoritative cost per call.
  {
    name: "kimi3",
    provider: "kimi-code",
    modelId: "kimi-k3",
    contextWindow: 256_000,
    costPer1kIn: 0.0006,
    costPer1kOut: 0.0025,
    status: "candidate",
    findingsFirstCaught: [],
  },
  // Local Grok CLI ("Grok Build") — no API key, uses your Grok subscription.
  // modelId "default" lets the CLI pick its default model.
  {
    name: "grok-cli",
    provider: "grok-cli",
    modelId: "default",
    contextWindow: 1_000_000, // Grok 4.5 ~1M-token context
    costPer1kIn: 0.002,
    costPer1kOut: 0.01,
    status: "promoted",
    findingsFirstCaught: [],
  },
  {
    name: "claude-fable-5",
    provider: "anthropic",
    modelId: "claude-fable-5",
    contextWindow: 200_000,
    costPer1kIn: 0.003,
    costPer1kOut: 0.015,
    status: "candidate",
    findingsFirstCaught: [],
  },
  {
    name: "claude-opus-4-8",
    provider: "anthropic",
    modelId: "claude-opus-4-8",
    contextWindow: 200_000,
    costPer1kIn: 0.005,
    costPer1kOut: 0.025,
    status: "candidate",
    findingsFirstCaught: [],
  },
  // OpenAI API-key backend. Default is GPT-5.6 Sol — the frontier reasoning model
  // in the GPT-5.6 family (id `gpt-5.6-sol`; the `gpt-5.6` alias also routes here),
  // built for long-horizon agentic work, which fits Viper's cross-contract PoC
  // synthesis. 1.05M context; $5/1M in, $30/1M out. Override via VIPER_OPENAI_MODEL.
  {
    name: "openai",
    provider: "openai",
    modelId: "gpt-5.6-sol",
    contextWindow: 1_050_000,
    costPer1kIn: 0.005,
    costPer1kOut: 0.03,
    status: "candidate",
    findingsFirstCaught: [],
  },
];

/** Enabledness ordering used when reconciling seed vs persisted status on load —
 *  a reload never increases a model's enabledness except via a real promotion. */
const STATUS_RANK: Record<ModelRegistryEntry["status"], number> = { deprecated: 0, candidate: 1, promoted: 2 };

export interface PromotionDecision {
  promote: boolean;
  reason: string;
}

export class ModelRegistry {
  private entries: Map<string, ModelRegistryEntry>;

  private constructor(entries: ModelRegistryEntry[]) {
    this.entries = new Map(entries.map(e => [e.name, e]));
  }

  static seeded(): ModelRegistry {
    // Deep clone so mutation never leaks back into the exported seed constant.
    return new ModelRegistry(SEED_REGISTRY.map(e => ({ ...e, findingsFirstCaught: [...e.findingsFirstCaught] })));
  }

  /**
   * Load from disk, falling back to the seed on first run.
   *
   * The SEED (code) is the source of truth for CONFIG — modelId, costs,
   * contextWindow, and the default status. The persisted file only carries
   * ACCUMULATED data: eval `scores`, first-catch `findingsFirstCaught`, and
   * runtime promotions (`promotedAt`). So editing a model's config in code takes
   * effect on the next load, while learned data survives — and a job that
   * re-saves the registry (for first-catch credit) can't freeze a stale status.
   * A genuine runtime promotion sets `promotedAt`, which is preserved.
   */
  static load(dataDir: string): ModelRegistry {
    const file = path.join(dataDir, "registry.json");
    if (!fs.existsSync(file)) return ModelRegistry.seeded();
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as ModelRegistryEntry[];
      const persisted = new Map(raw.map(e => [e.name, e]));
      const merged: ModelRegistryEntry[] = SEED_REGISTRY.map(seed => {
        const p = persisted.get(seed.name);
        if (!p) return { ...seed, findingsFirstCaught: [...seed.findingsFirstCaught] };
        return {
          ...seed,
          scores: p.scores,
          promotedAt: p.promotedAt,
          // Seed drives the DEFAULT status, but a reload must NEVER silently
          // re-enable a model that was demoted/deprecated at runtime (that could
          // put a deprecated model back into promoted() scheduling). So: a
          // persisted `deprecated` always wins; a genuine runtime promotion
          // (`promotedAt`) promotes; otherwise keep whichever of seed/persisted is
          // LESS enabled (deprecated < candidate < promoted) — preserving a manual
          // demotion without letting a stale file re-promote.
          status:
            p.status === "deprecated"
              ? "deprecated"
              : p.promotedAt
                ? "promoted"
                : STATUS_RANK[p.status] < STATUS_RANK[seed.status]
                  ? p.status
                  : seed.status,
          findingsFirstCaught: [...(p.findingsFirstCaught ?? [])],
        };
      });
      // Preserve any persisted entries the seed doesn't know about (ad-hoc adds).
      for (const p of raw) {
        if (!SEED_REGISTRY.some(s => s.name === p.name)) merged.push(p);
      }
      return new ModelRegistry(merged);
    } catch {
      return ModelRegistry.seeded();
    }
  }

  save(dataDir: string): void {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "registry.json"),
      JSON.stringify([...this.entries.values()], null, 2),
    );
  }

  get(name: string): ModelRegistryEntry | undefined {
    return this.entries.get(name);
  }

  all(): ModelRegistryEntry[] {
    return [...this.entries.values()];
  }

  promoted(): ModelRegistryEntry[] {
    return this.all().filter(e => e.status === "promoted");
  }

  candidates(): ModelRegistryEntry[] {
    return this.all().filter(e => e.status === "candidate");
  }

  upsert(entry: ModelRegistryEntry): void {
    this.entries.set(entry.name, entry);
  }

  recordScores(name: string, scores: ModelScores): void {
    const e = this.entries.get(name);
    if (e) e.scores = scores;
  }

  /**
   * Promotion gate (§5.3). Compares a benchmarked candidate against the best
   * currently-promoted model. Pure — the caller applies the decision.
   */
  evaluatePromotion(name: string): PromotionDecision {
    const cand = this.entries.get(name);
    if (!cand) return { promote: false, reason: `unknown model ${name}` };
    if (!cand.scores) return { promote: false, reason: "candidate has no benchmark scores yet" };

    const incumbents = this.promoted().filter(e => e.scores && e.name !== name);
    if (incumbents.length === 0) {
      return { promote: true, reason: "no scored incumbent — candidate becomes the baseline" };
    }
    // "Best incumbent" = highest detection among promoted.
    const best = incumbents.reduce((a, b) =>
      (b.scores as ModelScores).detection > (a.scores as ModelScores).detection ? b : a,
    );
    const bScores = best.scores as ModelScores;
    const cScores = cand.scores;

    if (cScores.detection <= bScores.detection) {
      return {
        promote: false,
        reason: `detection ${cScores.detection.toFixed(2)} ≤ incumbent ${best.name} ${bScores.detection.toFixed(2)}`,
      };
    }
    if (cScores.fp > bScores.fp) {
      return {
        promote: false,
        reason: `precision regression: fp ${cScores.fp.toFixed(2)} > incumbent ${bScores.fp.toFixed(2)}`,
      };
    }
    return {
      promote: true,
      reason: `beats ${best.name} on detection (${cScores.detection.toFixed(2)} > ${bScores.detection.toFixed(2)}) with no precision regression`,
    };
  }

  promote(name: string, at: string): void {
    const e = this.entries.get(name);
    if (e) {
      e.status = "promoted";
      e.promotedAt = at;
    }
  }

  deprecate(name: string): void {
    const e = this.entries.get(name);
    if (e) e.status = "deprecated";
  }

  /** Record that `model` was the first to catch `findingId` (capability provenance §5.5). */
  creditFirstCatch(model: string, findingId: string): void {
    const e = this.entries.get(model);
    if (e && !e.findingsFirstCaught.includes(findingId)) {
      e.findingsFirstCaught.push(findingId);
    }
  }
}
