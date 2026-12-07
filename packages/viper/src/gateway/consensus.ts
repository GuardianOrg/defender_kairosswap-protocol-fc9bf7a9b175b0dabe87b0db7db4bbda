/**
 * Ensemble reconciliation (§2.6, M4).
 *
 * When several models review the same target, cross-model agreement raises
 * precision and a newly-added model is additive on day one. Because every
 * reported finding is already execution-validated (a PoC ran and passed),
 * consensus here is a DEDUP + AGREEMENT-ANNOTATION step, not a vote on whether a
 * bug is real — the sandbox already answered that.
 *
 * Two validated findings are "the same" if they share target, attack class, and
 * the broken invariant (or, absent an invariant, a normalized title). We merge
 * them, union their `modelsFoundBy`, and keep the highest severity.
 */

import type { Finding, Severity } from "../types";
import { mergeBuilds } from "../util/merge";

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  informational: 1,
};

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function findingKey(f: Finding): string {
  const discriminator = f.brokenInvariant ?? normalizeTitle(f.title);
  return `${f.target}::${f.class}::${discriminator}`;
}

/**
 * Merge a set of validated findings (possibly from multiple models) into a
 * de-duplicated set, unioning discoverers and keeping max severity.
 */
export function reconcile(findings: Finding[]): Finding[] {
  const byKey = new Map<string, Finding>();
  for (const f of findings) {
    const key = findingKey(f);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...f,
        modelsFoundBy: [...new Set(f.modelsFoundBy)],
        modelBuilds: mergeBuilds(f.modelBuilds),
      });
      continue;
    }
    const models = new Set([...existing.modelsFoundBy, ...f.modelsFoundBy]);
    existing.modelsFoundBy = [...models];
    existing.modelBuilds = mergeBuilds(existing.modelBuilds, f.modelBuilds);
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.severity]) {
      existing.severity = f.severity;
    }
    // Prefer a PoC that is honestly priced, then the longer (more complete) one.
    if ((f.honestPriced && !existing.honestPriced) || f.poc.length > existing.poc.length) {
      existing.poc = f.poc;
      existing.honestPriced = f.honestPriced;
      existing.profitDelta = f.profitDelta;
    }
  }
  return [...byKey.values()];
}

/** Findings that ≥`quorum` distinct models independently reproduced. */
export function consensusFindings(findings: Finding[], quorum: number): Finding[] {
  return reconcile(findings).filter(f => f.modelsFoundBy.length >= quorum);
}
