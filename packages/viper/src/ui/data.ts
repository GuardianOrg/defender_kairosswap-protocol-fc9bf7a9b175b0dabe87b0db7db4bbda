/**
 * Data layer for the triage UI (§UI).
 *
 * Reads the review artifacts under `.viper/` — the validated finding store and the
 * per-model Trail of Bits reports — and merges them into a single severity-ranked
 * `Issue` list the UI renders. PoC-proven findings and unproven ToB leads share the
 * SAME deterministic id (`VIP-<hash of target:class:title>`), so a lead that was later
 * validated collapses into its proven finding (we keep the proven one). Everything
 * here is pure + filesystem-read-only; triage state lives in `triage.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import type { Finding, ModelBuildMap, TobFinding, TobReport } from "../types";
import { mergeBuilds } from "../util/merge";
import { ATTACK_CLASSES } from "../types";
import { hashId } from "../engine/parse";
import { severityRank } from "../reporting/severity";
import type { TriageComment, TriageEntry, TriageStatus } from "./triage";

export interface Issue {
  id: string;
  /** Human reference by severity letter + index (C-1, H-2, M-3, L-1, I-4). Assigned
   *  after the deterministic sort, so it's stable across runs unless findings change. */
  ref: string;
  /** proven = execution-validated finding; lead = ToB companion lead (unproven). */
  kind: "validated" | "lead";
  severity: string;
  class: string;
  title: string;
  target: string;
  description?: string;
  /** The executed Foundry PoC (validated findings only). */
  poc?: string;
  /** Net extracted value, decimal string; null/undefined for invariant/qualitative. */
  profitDelta?: string | null;
  brokenInvariant?: string;
  suggestedFix?: string;
  /** ToB lead: can a Foundry PoC settle it, and the 1–2 sentence exploit sketch. */
  pocable?: boolean;
  detail?: string;
  /** Models that produced it (findings: reproduced-by; leads: which models surfaced it).
   *  Stable registry aliases — these are the filter keys. */
  models: string[];
  /** Alias → full builds behind it, e.g. `{ "claude-code-opus": ["claude-opus-5[1m]"] }`.
   *  Empty when the issue predates build capture or its provider reports no build; the
   *  UI then shows the alias alone. */
  modelBuilds: ModelBuildMap;
  /** Report artifact ids (basenames) whose narrative covers this issue — for a
   *  "view in full report" link, especially for terse leads. */
  sourceReports: string[];
  /** Triage state merged from the overlay. */
  triage: TriageStatus;
  triageNote?: string;
  triagePrLink?: string;
  triageAt?: string;
  triageBy?: string;
  /** Append-only discussion thread (hosted board). */
  comments?: TriageComment[];
}

export interface ReportMeta {
  id: string; // the file basename (no extension)
  model: string;
  /** The build that alias resolved to for this report, when recorded. */
  modelBuild?: string;
  target: string;
  at: string;
  kind: "tob" | "audit";
  /** Severity tally for the list card (from the structured findings when present). */
  counts?: Record<string, number>;
  title: string;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function toAttackClass(cls: string): string {
  return (ATTACK_CLASSES as readonly string[]).includes(cls) ? cls : "other";
}

/** Deterministic id shared by a finding and the lead it was promoted from. */
export function issueId(target: string, cls: string, title: string): string {
  return `VIP-${hashId(`${target}:${toAttackClass(cls)}:${title}`)}`;
}

function loadFindings(dataDir: string): Finding[] {
  const f = readJson<Finding[]>(path.join(dataDir, "findings.json"));
  return Array.isArray(f) ? f : [];
}

/** All ToB reports (structured .json), newest first. */
function loadTobReports(dataDir: string): Array<{ base: string; report: TobReport }> {
  const dir = path.join(dataDir, "reports");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter(n => n.startsWith("tob-") && n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Array<{ base: string; report: TobReport }> = [];
  for (const n of files) {
    const report = readJson<TobReport>(path.join(dir, n));
    if (report && Array.isArray(report.findings)) out.push({ base: n.replace(/\.json$/, ""), report });
  }
  return out.sort((a, b) => (a.report.at < b.report.at ? 1 : -1));
}

/**
 * Merge validated findings + deduped ToB leads into one severity-ranked Issue list.
 * Triage state is applied from the overlay; a lead sharing an id with a validated
 * finding is dropped (the proven one wins).
 */
export function loadIssues(dataDir: string, triage: Record<string, TriageEntry>): Issue[] {
  const byId = new Map<string, Issue>();

  for (const f of loadFindings(dataDir)) {
    byId.set(f.id, {
      id: f.id,
      ref: "",
      kind: "validated",
      severity: f.severity,
      class: f.class,
      title: f.title,
      target: f.target,
      description: f.description,
      poc: f.poc || undefined,
      profitDelta: f.profitDelta,
      brokenInvariant: f.brokenInvariant,
      suggestedFix: f.suggestedFix,
      models: f.modelsFoundBy ?? [],
      modelBuilds: f.modelBuilds ?? {},
      sourceReports: [],
      triage: "open",
    });
  }

  // Leads, deduped across models by shared id. Track which models + reports cover each.
  const leadModels = new Map<string, Set<string>>();
  /** issue id → alias → builds, mirroring Finding.modelBuilds for unproven leads. */
  const leadBuilds = new Map<string, ModelBuildMap>();
  const leadReports = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, id: string, v: string) =>
    (m.get(id) ?? m.set(id, new Set()).get(id)!).add(v);
  for (const { base, report } of loadTobReports(dataDir)) {
    for (const lead of report.findings as TobFinding[]) {
      const id = issueId(report.target, lead.class, lead.title);
      add(leadModels, id, report.model);
      if (report.modelBuild) {
        leadBuilds.set(id, mergeBuilds(leadBuilds.get(id), { [report.model]: [report.modelBuild] }) ?? {});
      }
      add(leadReports, id, base);
      if (byId.has(id) && byId.get(id)!.kind === "validated") continue; // proven wins
      const existing = byId.get(id);
      if (!existing) {
        byId.set(id, {
          id,
          ref: "",
          kind: "lead",
          severity: lead.severity,
          class: lead.class,
          title: lead.title,
          target: report.target,
          detail: lead.detail,
          pocable: lead.pocable,
          models: [...leadModels.get(id)!],
          modelBuilds: leadBuilds.get(id) ?? {},
          sourceReports: [...leadReports.get(id)!],
          triage: "open",
        });
      }
    }
  }
  // Fold accumulated model + report credit onto every issue.
  for (const [id, iss] of byId) {
    if (leadModels.has(id)) iss.models = [...new Set([...iss.models, ...leadModels.get(id)!])];
    if (leadBuilds.has(id)) iss.modelBuilds = mergeBuilds(iss.modelBuilds, leadBuilds.get(id)) ?? {};
    if (leadReports.has(id)) iss.sourceReports = [...new Set([...iss.sourceReports, ...leadReports.get(id)!])];
  }

  const issues = [...byId.values()]
    .map(iss => {
      const t = triage[iss.id];
      if (!t) return iss;
      // Uniform thread for both boards: a legacy local `note` surfaces as one comment.
      const comments = t.comments ?? (t.note ? [{ author: t.by ?? "local", text: t.note, at: t.at }] : undefined);
      return { ...iss, triage: t.status, triageNote: t.note, triagePrLink: t.prLink, triageAt: t.at, triageBy: t.by, comments };
    })
    // Severity first (critical→info), then proven before leads, then title.
    .sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.kind === b.kind ? 0 : a.kind === "validated" ? -1 : 1) ||
        a.title.localeCompare(b.title),
    );

  // Assign severity-letter reference codes (C-1, H-2, …) in the sorted order.
  const letter: Record<string, string> = { critical: "C", high: "H", medium: "M", low: "L", informational: "I" };
  const n: Record<string, number> = {};
  for (const iss of issues) {
    const L = letter[iss.severity] ?? "X";
    n[L] = (n[L] ?? 0) + 1;
    iss.ref = `${L}-${n[L]}`;
  }
  return issues;
}

/** Report artifacts (ToB + audit) for the reports list, newest first. */
export function loadReports(dataDir: string): ReportMeta[] {
  const out: ReportMeta[] = [];
  for (const { base, report } of loadTobReports(dataDir)) {
    const counts: Record<string, number> = {};
    for (const f of report.findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
    out.push({
      id: base,
      model: report.model,
      modelBuild: report.modelBuild,
      target: report.target,
      at: report.at,
      kind: "tob",
      counts,
      // Alias + the build behind it, matching the issue card's `alias (build)` form.
      title: `Trail of Bits — ${report.model}${report.modelBuild ? ` (${report.modelBuild})` : ""}`,
    });
  }
  try {
    for (const n of fs.readdirSync(dataDir).filter(x => x.startsWith("audit-report-") && x.endsWith(".md"))) {
      const at = (n.match(/(\d{4}-\d{2}-\d{2}[T\d-]*)/)?.[1] ?? "").replace(/\.md$/, "");
      out.push({ id: n.replace(/\.md$/, ""), model: "merged", target: "SwapCore@kairos", at, kind: "audit", title: "Merged audit report" });
    }
  } catch {
    /* no audit reports */
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Raw markdown for a report id (ToB .md under reports/, or an audit-report at the root). */
export function readReportMarkdown(dataDir: string, id: string): string | undefined {
  // Guard against traversal — id must be a plain basename.
  if (id.includes("/") || id.includes("..") || id.includes("\\")) return undefined;
  const candidates = id.startsWith("audit-report-")
    ? [path.join(dataDir, `${id}.md`)]
    : [path.join(dataDir, "reports", `${id}.md`)];
  for (const c of candidates) {
    try {
      return fs.readFileSync(c, "utf8");
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/**
 * Compose a self-contained handoff prompt for another agent to investigate/confirm/fix
 * this issue — full context, no repo knowledge assumed beyond the source tree.
 */
export function composeAgentPrompt(issue: Issue): string {
  const lines: string[] = [
    `You are a senior smart-contract security engineer investigating a specific finding`,
    `from the Kairos Viper reviewer against the KairosSwap protocol (packages/hardhat/contracts).`,
    ``,
    `## Finding ${issue.ref}`,
    `- Title: ${issue.title}`,
    `- Severity: ${issue.severity}`,
    `- Class: ${issue.class}`,
    `- Target: ${issue.target}`,
    `- Status: ${issue.kind === "validated" ? "EXECUTION-VALIDATED (a Foundry PoC proved it)" : "UNPROVEN ToB LEAD (not yet PoC-confirmed)"}`,
    `- Surfaced by: ${issue.models.join(", ") || "n/a"}`,
  ];
  if (issue.profitDelta != null) lines.push(`- Net extracted value (PoC, bounded-capital priced): ${issue.profitDelta}`);
  if (issue.brokenInvariant) lines.push(`- Broken invariant: ${issue.brokenInvariant}`);
  lines.push("", "## What was reported");
  lines.push(issue.description ?? issue.detail ?? "(no detailed writeup captured)");
  if (issue.poc) {
    lines.push("", "## Proof of concept (executed Foundry test)", "```solidity", issue.poc, "```");
  }
  if (issue.suggestedFix) lines.push("", "## Suggested fix (model-authored, unverified)", issue.suggestedFix);
  lines.push(
    "",
    "## Your task",
    issue.kind === "validated"
      ? "Independently CONFIRM the finding by reading the cited contracts, assess real-world exploitability and impact, and propose a concrete, minimal fix with a regression test. Challenge the PoC's assumptions (is the profit real after fees/capital? does it hold on mainnet state?)."
      : "This lead is UNPROVEN. Read the cited contracts, determine whether it is real, and either (a) write a Foundry PoC that proves it and quantifies impact, or (b) explain precisely why it cannot occur. Do not assume it is valid.",
    "Cite exact files and line numbers. Be adversarial and precise.",
  );
  return lines.join("\n");
}
