/**
 * Root-cause clustering for the triage board.
 *
 * Exact-title dedup is useless for security findings — the same underlying bug is
 * phrased differently by different models/runs, and many "findings" are variations on
 * one shared vulnerable primitive (e.g. a permissionless index poke with several
 * downstream exploits). So we cluster by ROOT CAUSE with an LLM, but structured to be:
 *   - cheap: one grounded model call over the compact finding list (not O(n²) pairs);
 *   - grounded/skeptical: default to KEEP-SEPARATE unless the same mechanism is shared;
 *   - auditable + reversible: persisted as a `clusters.json` OVERLAY that never mutates
 *     the finding store; triage stays keyed by issue id, so re-clustering never loses it.
 *
 * This module owns the pure logic (prompt + parse + assemble). The gateway call is
 * injected as `complete`, so it works with any backend and is testable offline.
 */

import fs from "node:fs";
import path from "node:path";
import { extractJsonArray, hashId } from "../engine/parse";
import { severityRank } from "../reporting/severity";
import type { Issue } from "./data";

export interface Cluster {
  /** Stable id derived from the (sorted) member set. */
  id: string;
  canonicalTitle: string;
  /** One line: why these share a root cause (empty for singletons). */
  rationale: string;
  /** Highest severity among members. */
  severity: string;
  memberIds: string[];
}

export interface ClusterStore {
  at: string;
  model: string;
  clusters: Cluster[];
}

const FILE = "clusters.json";

export function loadClusters(dataDir: string): ClusterStore | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, FILE), "utf8"));
    return raw && Array.isArray(raw.clusters) ? (raw as ClusterStore) : undefined;
  } catch {
    return undefined;
  }
}

export function saveClusters(dataDir: string, store: ClusterStore): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = path.join(dataDir, `${FILE}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, path.join(dataDir, FILE));
}

const SYSTEM = [
  "You are a security-audit triage assistant. You are given a list of findings from an",
  "automated reviewer of a Solidity protocol. Group them by SHARED ROOT CAUSE — the same",
  "underlying vulnerable primitive / code path / mechanism — NOT merely the same category.",
  "",
  "Rules:",
  "- Two findings belong together ONLY if fixing the same root cause would address both",
  "  (e.g. several exploits that all stem from one permissionless setter, or the same",
  "  unchecked arithmetic reached via different callers). Different bugs that happen to be",
  "  in the same class (e.g. two unrelated oracle issues) must stay SEPARATE.",
  "- Be conservative: when unsure, keep findings separate. A cluster of one is fine.",
  "- Every finding id must appear in exactly one cluster.",
  "- Give each cluster a concise canonicalTitle naming the root cause, and a one-sentence",
  "  rationale for why its members share it.",
  "",
  "Output ONLY a JSON array (no prose), each element:",
  '  { "canonicalTitle": string, "rationale": string, "memberIds": [string, ...] }',
].join("\n");

function userPrompt(issues: Issue[]): string {
  const lines = issues.map(
    i => `- ${i.id} (${i.severity}/${i.class}) ${i.title}${i.detail || i.description ? ` — ${(i.detail ?? i.description ?? "").slice(0, 240)}` : ""}`,
  );
  return [
    `Cluster these ${issues.length} findings by shared root cause. Use the exact ids.`,
    "",
    ...lines,
    "",
    "Return the JSON array of clusters now.",
  ].join("\n");
}

/** The injected model call: system + user -> raw model text. */
export type CompleteFn = (system: string, user: string) => Promise<string>;

/**
 * Cluster the issues by root cause. Unknown/duplicate member ids are dropped; any issue
 * the model did not place becomes its own singleton cluster (nothing is ever lost).
 */
export async function clusterIssues(
  issues: Issue[],
  complete: CompleteFn,
  opts: { model: string; at: string },
): Promise<ClusterStore> {
  if (issues.length === 0) return { at: opts.at, model: opts.model, clusters: [] };

  const text = await complete(SYSTEM, userPrompt(issues));
  const raw = extractJsonArray(text) as Array<{ canonicalTitle?: unknown; rationale?: unknown; memberIds?: unknown }>;

  const byId = new Map(issues.map(i => [i.id, i]));
  const placed = new Set<string>();
  const clusters: Cluster[] = [];

  for (const c of Array.isArray(raw) ? raw : []) {
    const members = (Array.isArray(c.memberIds) ? c.memberIds : []).filter((id): id is string => {
      // Claim each id as we accept it, so a REPEAT within this same cluster (e.g.
      // ["a","a"]) is dropped too — not just ids already placed by a prior cluster.
      if (typeof id !== "string" || !byId.has(id) || placed.has(id)) return false;
      placed.add(id);
      return true;
    });
    if (members.length === 0) continue;
    clusters.push(makeCluster(members, byId, typeof c.canonicalTitle === "string" ? c.canonicalTitle : "", typeof c.rationale === "string" ? c.rationale : ""));
  }

  // Anything the model omitted survives as a singleton — never dropped.
  for (const i of issues) {
    if (placed.has(i.id)) continue;
    placed.add(i.id);
    clusters.push(makeCluster([i.id], byId, i.title, ""));
  }

  clusters.sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || b.memberIds.length - a.memberIds.length || a.canonicalTitle.localeCompare(b.canonicalTitle),
  );
  return { at: opts.at, model: opts.model, clusters };
}

function makeCluster(memberIds: string[], byId: Map<string, Issue>, title: string, rationale: string): Cluster {
  const sev = memberIds
    .map(id => byId.get(id)!.severity)
    .sort((a, b) => severityRank(a) - severityRank(b))[0];
  const canonical = title.trim() || byId.get(memberIds[0])!.title;
  return {
    id: `CL-${hashId([...memberIds].sort().join(","))}`,
    canonicalTitle: canonical,
    rationale: memberIds.length > 1 ? rationale.trim() : "",
    severity: sev,
    memberIds,
  };
}
