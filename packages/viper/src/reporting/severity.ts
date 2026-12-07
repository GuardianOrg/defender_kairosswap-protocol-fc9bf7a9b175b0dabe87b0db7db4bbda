/**
 * Severity helpers for the free-form ToB-scale severity strings (critical, high,
 * medium, low, informational, undetermined). Shared by the engine's live summary
 * and the report so "is anything high/critical?" is answered identically.
 */

export function normalizeSeverity(s: string): string {
  return s.trim().toLowerCase();
}

/** The operator's headline question: does this need attention now? */
export function isHighOrCritical(s: string): boolean {
  const n = normalizeSeverity(s);
  return n === "high" || n === "critical";
}

const RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  informational: 4,
  undetermined: 5,
};

/** Lower = more severe; unknown labels sort last. */
export function severityRank(s: string): number {
  return RANK[normalizeSeverity(s)] ?? 6;
}

export function tallySeverity(items: { severity: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) {
    const k = normalizeSeverity(it.severity);
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}
