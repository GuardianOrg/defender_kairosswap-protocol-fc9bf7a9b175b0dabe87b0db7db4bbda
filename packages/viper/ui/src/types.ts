export type TriageStatus = "open" | "resolved" | "accepted";
export type Severity = "critical" | "high" | "medium" | "low" | "informational";

export interface TriageComment {
  author: string;
  text: string;
  at: string;
}

/** Live triage state as returned by the hosted triage API, keyed by issue id. */
export interface TriageEntry {
  status: TriageStatus;
  prLink?: string;
  at: string;
  by?: string;
  comments?: TriageComment[];
}

export interface Issue {
  id: string;
  ref: string;
  kind: "validated" | "lead";
  severity: string;
  class: string;
  title: string;
  target: string;
  description?: string;
  poc?: string;
  profitDelta?: string | null;
  brokenInvariant?: string;
  suggestedFix?: string;
  pocable?: boolean;
  detail?: string;
  /** Stable registry aliases — the filter keys. */
  models: string[];
  /** Alias → full builds behind it (`{ "claude-code-opus": ["claude-opus-5[1m]"] }`).
   *  May be empty for issues found before build capture; render `models` alone then. */
  modelBuilds?: Record<string, string[]>;
  sourceReports: string[];
  triage: TriageStatus;
  triageNote?: string;
  triagePrLink?: string;
  triageAt?: string;
  /** Who last changed triage (hosted mode — attributed server-side from the token). */
  triageBy?: string;
  /** Append-only discussion thread (hosted mode). */
  comments?: TriageComment[];
}

export interface ReportMeta {
  id: string;
  model: string;
  modelBuild?: string;
  target: string;
  at: string;
  kind: "tob" | "audit";
  counts?: Record<string, number>;
  title: string;
}

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "informational"];

export interface Cluster {
  id: string;
  canonicalTitle: string;
  rationale: string;
  severity: string;
  memberIds: string[];
}

export interface ClusterStore {
  at: string;
  model: string;
  clusters: Cluster[];
}
