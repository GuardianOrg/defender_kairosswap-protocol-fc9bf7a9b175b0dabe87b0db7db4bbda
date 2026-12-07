/**
 * Finding store + diff (§3G).
 *
 * Persists validated findings and computes what is NEW or CHANGED versus history
 * for a target, so a scheduled run reports only new/changed validated findings
 * (M5 DoD) rather than re-alerting the same issue every week. Human triage writes
 * status back here, closing the learning loop (§3G).
 */

import fs from "node:fs";
import path from "node:path";
import type { Finding } from "../types";
import { findingKey } from "../gateway/consensus";
import { mergeBuilds } from "../util/merge";

export interface DiffResult {
  new: Finding[];
  changed: Finding[];
  unchanged: Finding[];
}

export class FindingStore {
  private findings: Map<string, Finding>;

  private constructor(findings: Finding[]) {
    this.findings = new Map(findings.map(f => [f.id, f]));
  }

  static load(dataDir: string): FindingStore {
    const file = path.join(dataDir, "findings.json");
    if (!fs.existsSync(file)) return new FindingStore([]);
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Finding[];
      return new FindingStore(raw);
    } catch {
      return new FindingStore([]);
    }
  }

  save(dataDir: string): void {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "findings.json"),
      JSON.stringify([...this.findings.values()], null, 2),
    );
  }

  all(): Finding[] {
    return [...this.findings.values()];
  }

  forTarget(target: string): Finding[] {
    return this.all().filter(f => f.target === target);
  }

  /**
   * Diff a fresh batch (already reconciled across models) against stored history.
   * Identity is the semantic finding key (target/class/invariant-or-title), so a
   * regenerated PoC for the same bug is "changed", not "new".
   */
  diff(fresh: Finding[]): DiffResult {
    const byKey = new Map<string, Finding>();
    for (const f of this.all()) byKey.set(findingKey(f), f);

    const result: DiffResult = { new: [], changed: [], unchanged: [] };
    for (const f of fresh) {
      const key = findingKey(f);
      const prior = byKey.get(key);
      if (!prior) result.new.push(f);
      // Re-alert on a severity change only. Status is human-triage-owned and a
      // fresh scan is always "open", so comparing it would re-flag every run;
      // `upsertAll` persists the new severity so this converges.
      else if (prior.severity !== f.severity) result.changed.push(f);
      else result.unchanged.push(f);
    }
    return result;
  }

  /** Merge a fresh batch into history, preserving human-set status/fixCommit. */
  upsertAll(fresh: Finding[]): void {
    const byKey = new Map<string, Finding>();
    for (const f of this.all()) byKey.set(findingKey(f), f);
    for (const f of fresh) {
      const key = findingKey(f);
      const prior = byKey.get(key);
      if (prior) {
        // Take the fresh model-authored content (severity, class, title,
        // description, PoC, pricing) so a re-scan's diff converges; preserve
        // human triage (status, fixCommit) and provenance (id, firstFound).
        this.findings.set(prior.id, {
          ...f,
          id: prior.id,
          status: prior.status,
          fixCommit: prior.fixCommit,
          firstFound: prior.firstFound,
          modelsFoundBy: [...new Set([...prior.modelsFoundBy, ...f.modelsFoundBy])],
          // Build provenance accumulates the same way, so a finding re-found after a
          // model upgrade lists both builds that caught it.
          modelBuilds: mergeBuilds(prior.modelBuilds, f.modelBuilds),
        });
      } else {
        this.findings.set(f.id, f);
        byKey.set(key, f);
      }
    }
  }

  /** Triage write-back — human sets status / fix commit. */
  setStatus(id: string, status: Finding["status"], fixCommit?: string): boolean {
    const f = this.findings.get(id);
    if (!f) return false;
    f.status = status;
    if (fixCommit) f.fixCommit = fixCommit;
    return true;
  }
}
