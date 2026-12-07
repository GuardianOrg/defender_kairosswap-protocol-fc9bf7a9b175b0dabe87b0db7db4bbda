/**
 * Audit-report generator (§3G).
 *
 * Turns the validated finding store + tool coverage into a single markdown audit
 * report — the automated, execution-grounded replacement for the manual
 * "prompt a model to use the Trail of Bits skill, then write a report" flow.
 *
 * Every finding in the body is backed by an executed PoC (or a broken invariant),
 * so the report is a record of what was *proven*, not what was speculated. The
 * coverage appendix states exactly which tools ran, so a reader knows what the
 * review did and did not exercise.
 */

import type { AttackClass, Finding, ModelBuildMap, Severity, StaticFinding, TobFinding, ToolCoverage } from "../types";
import { ATTACK_CLASSES } from "../types";
import { hashId } from "../engine/parse";
import { mergeBuilds } from "../util/merge";
import { isHighOrCritical, severityRank } from "./severity";

/** `alias (build)` for each alias that has a recorded build; bare alias otherwise.
 *  A report must name the build, since the registry alias moves between versions. */
function withBuilds(aliases: string[], builds?: ModelBuildMap): string {
  return aliases
    .map(a => {
      const b = builds?.[a] ?? [];
      return b.length > 0 ? `${a} (${b.join(", ")})` : a;
    })
    .join(", ");
}

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "informational"];

export interface AuditReportInput {
  title: string;
  target: string;
  date: string;
  /** Models that RAN this review session (not necessarily the ones that found the
   *  listed findings — those come from the persistent store and are attributed
   *  per-finding via `modelsFoundBy`). */
  models: string[];
  /** Alias → the model build that actually served this session, when reported. The
   *  registry pins moving aliases (`opus[1m]`), so this is what makes the report
   *  reproducible after a model upgrade. */
  modelBuilds?: ModelBuildMap;
  /** Knowledge-base version (threat model / methodology). */
  methodologyVersion: string;
  findings: Finding[];
  coverage: ToolCoverage;
  /** Advisory static-analysis signals (context, not findings). */
  staticSignals?: StaticFinding[];
  /** Trail of Bits companion leads (from every model), cross-referenced below. */
  tobFindings?: TobFinding[];
  /** Cross-run hypothesis coverage from the ledger. */
  ledgerCoverage?: { distinct: number; validated: number; deadEnds: number; inconclusive?: number };
  /** ToB pass coverage for this run — so a failed/partial pass isn't read as clean. */
  tobStatus?: { attempted: number; succeeded: number };
}

/** Normalize a title to a token set for fuzzy cross-referencing. */
function titleTokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(t => t.length > 2),
  );
}

/** Map a free-form ToB class onto the AttackClass taxonomy using the SAME rule the
 *  engine applies when it promotes a lead, so class comparisons line up on both sides. */
function toAttackClass(cls: string): AttackClass {
  return (ATTACK_CLASSES as readonly string[]).includes(cls) ? (cls as AttackClass) : "other";
}

/** The deterministic id a ToB lead carries once it is promoted to a hypothesis and
 *  validated — identical to the engine's `VIP-<hash of target:class:title>` key. An
 *  exact match against a validated finding means THAT finding was promoted from THIS
 *  lead, so it is genuinely proven (no guessing). */
function tobFindingId(tob: TobFinding, target: string): string {
  return `VIP-${hashId(`${target}:${toAttackClass(tob.class)}:${tob.title}`)}`;
}

/** A ToB lead counts as PoC-validated on a STABLE identity, not loose word overlap:
 *  primarily an exact deterministic-id match (the validated finding promoted from
 *  this very lead). A fuzzy fallback covers a lead that validated under a re-derived
 *  title, but it now requires the SAME attack class AND a stronger overlap (≥60% and
 *  ≥2 shared tokens) — so two unrelated findings that merely share common words can
 *  no longer be cross-labeled as validated. */
export function isProven(tob: TobFinding, validated: Finding[], target: string): boolean {
  const exactId = tobFindingId(tob, target);
  if (validated.some(f => f.id === exactId)) return true;
  const cls = toAttackClass(tob.class);
  const a = titleTokens(tob.title);
  if (a.size === 0) return false;
  for (const f of validated) {
    if (f.class !== cls) continue; // class must match — kills common-word collisions
    const b = titleTokens(f.title);
    if (b.size === 0) continue;
    let shared = 0;
    for (const t of a) if (b.has(t)) shared += 1;
    if (shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6) return true;
  }
  return false;
}

/** Dedup ToB leads across models by normalized title, keeping the highest pocable flag. */
function dedupTob(tob: TobFinding[]): TobFinding[] {
  const byKey = new Map<string, TobFinding>();
  for (const t of tob) {
    const key = [...titleTokens(t.title)].sort().join(" ") || t.title.toLowerCase();
    const prior = byKey.get(key);
    if (!prior) byKey.set(key, t);
    else if (t.pocable && !prior.pocable) byKey.set(key, t);
  }
  return [...byKey.values()];
}

function countBySeverity(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    informational: 0,
  };
  for (const f of findings) counts[f.severity] += 1;
  return counts;
}

function coverageLine(coverage: ToolCoverage): string {
  const on = (b: boolean) => (b ? "✅ ran" : "⚪ not run");
  return [
    `| Foundry PoC execution | ${on(coverage.forge)} |`,
    `| Slither (static analysis, recon) | ${on(coverage.slither)} |`,
    `| Foundry stateful invariants | ${on(coverage.forge)} |`,
    `| Echidna (property fuzzing) | ${on(coverage.echidna)} |`,
    `| Medusa (property fuzzing) | ${on(coverage.medusa)} |`,
    `| Halmos (symbolic) | ${on(coverage.halmos)} |`,
  ].join("\n");
}

function findingSection(f: Finding, index: number): string {
  const priced =
    f.profitDelta != null
      ? `Net extracted value: \`${f.profitDelta}\`${f.honestPriced ? " (honest, bounded-capital pricing)" : " (raw)"}`
      : f.brokenInvariant
        ? `Impact: breaks invariant \`${f.brokenInvariant}\``
        : "Impact: qualitative";
  return [
    `### ${index}. [${f.severity.toUpperCase()}] ${f.title}`,
    "",
    `- **Class:** ${f.class}`,
    `- **Status:** ${f.status}`,
    `- **Target:** ${f.target} @ block ${f.block}`,
    `- **${priced}**`,
    `- **Discovered by:** ${withBuilds(f.modelsFoundBy, f.modelBuilds)}` +
      (f.modelsFoundBy.length > 1 ? ` — 🤝 corroborated by ${f.modelsFoundBy.length} independent models (higher confidence)` : ""),
    f.fixCommit ? `- **Fixed in:** ${f.fixCommit}` : "",
    "",
    "**Description**",
    "",
    f.description,
    "",
    f.suggestedFix ? `**Suggested fix**\n\n${f.suggestedFix}\n` : "",
    f.poc ? "**Proof of concept (executed)**\n\n```solidity\n" + f.poc + "\n```\n" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function generateAuditReport(input: AuditReportInput): string {
  const counts = countBySeverity(input.findings);
  const total = input.findings.length;
  const ordered = [...input.findings].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity),
  );

  const parts: string[] = [];
  parts.push(`# ${input.title}`);
  // The validated findings below come from the persistent store and may have been
  // discovered by EARLIER runs / other models — so attribute them explicitly instead
  // of letting the session's model set imply authorship (e.g. a kimi3 run that
  // validated nothing must not read as if kimi3 found the pre-existing findings).
  const discoverers = [...new Set(input.findings.flatMap(f => f.modelsFoundBy ?? []))].filter(Boolean);
  const header = [
    `**Target:** ${input.target}`,
    `**Date:** ${input.date}`,
    `**Reviewer:** Kairos Viper Bot (execution-grounded AI review)`,
    `**Models run this session:** ${withBuilds(input.models, input.modelBuilds) || "—"}`,
  ];
  if (input.findings.length > 0) {
    // Per-finding builds, merged across the findings each alias contributed to.
    const discovererBuilds = input.findings.reduce<ModelBuildMap | undefined>(
      (acc, f) => mergeBuilds(acc, f.modelBuilds),
      undefined,
    );
    header.push(`**Validated findings discovered by:** ${withBuilds(discoverers, discovererBuilds) || "—"}`);
  }
  header.push(`**Methodology version:** ${input.methodologyVersion}`);
  parts.push(header.join("  \n"));

  // PRIORITY banner — high/critical above all else. Pulls from BOTH the executed
  // findings and the ToB leads so the operator's first question ("anything urgent?")
  // is answered before anything else, or explicitly confirmed clean.
  const tobAll = dedupTob(input.tobFindings ?? []);
  const hcValidated = input.findings.filter(f => isHighOrCritical(f.severity));
  const hcTob = tobAll.filter(t => isHighOrCritical(t.severity));
  parts.push("## ⚠ Priority — high & critical");
  if (hcValidated.length === 0 && hcTob.length === 0) {
    parts.push("✅ **No high or critical findings** — neither execution-validated nor surfaced by the Trail of Bits methodology pass. (See coverage; absence of findings is not proof of security.)");
  } else {
    const lines: string[] = [];
    for (const f of [...hcValidated].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))) {
      lines.push(`- 🔴 **[${f.severity.toUpperCase()}] ${f.title}** — ✓ PoC-validated (${f.class})`);
    }
    for (const t of [...hcTob].sort((a, b) => severityRank(a.severity) - severityRank(b.severity))) {
      const proven = isProven(t, input.findings, input.target);
      lines.push(`- ${proven ? "🔴" : "🟠"} **[${t.severity.toUpperCase()}] ${t.title}** — ${proven ? "✓ PoC-validated" : t.pocable ? "○ ToB lead, unproven — investigate" : "ToB qualitative — human review"} (${t.class})`);
    }
    parts.push(`**${hcValidated.length + hcTob.length} high/critical item(s) — address these first:**\n\n` + lines.join("\n"));
  }

  parts.push("## Executive summary");
  parts.push(
    total === 0
      ? "No execution-validated findings. Every candidate either failed to compile, failed to run, or did not clear the economic-realism gate — so nothing is reported. Absence of findings is **not** proof of security; see coverage."
      : `${total} execution-validated finding(s): ` +
          SEVERITY_ORDER.filter(s => counts[s] > 0).map(s => `${counts[s]} ${s}`).join(", ") +
          ".",
  );
  // A failed/partial ToB pass must be stated — otherwise a crashed/unauthenticated
  // pass silently reads as "no qualitative findings".
  if (input.tobStatus && input.tobStatus.attempted > 0 && input.tobStatus.succeeded < input.tobStatus.attempted) {
    const { attempted, succeeded } = input.tobStatus;
    parts.push(
      succeeded === 0
        ? `> ⚠ **Trail of Bits pass FAILED for all ${attempted} model(s)** this run (CLI error / not authenticated) — there is **no ToB/qualitative coverage** here. Absence of ToB findings below reflects a failed pass, not a clean result.`
        : `> ⚠ **Trail of Bits pass ran for only ${succeeded}/${attempted} model(s)** this run — ToB/qualitative coverage is partial.`,
    );
  }
  if (input.ledgerCoverage) {
    const c = input.ledgerCoverage;
    const inconclusive = c.inconclusive ? `, ${c.inconclusive} inconclusive (PoC didn't build — will be retried)` : "";
    parts.push(
      `**Coverage (cumulative across runs):** ${c.distinct} distinct attack ideas, ` +
        `${c.validated} validated, ${c.deadEnds} explored-and-unproven${inconclusive}. ` +
        "Nothing is permanently skipped except items with committed test coverage; a dead-end here means *searched*, not *safe*.",
    );
  }

  parts.push("### Severity summary");
  parts.push(
    "| Severity | Count |\n|----------|-------|\n" +
      SEVERITY_ORDER.map(s => `| ${s} | ${counts[s]} |`).join("\n"),
  );

  parts.push("### Coverage");
  parts.push(
    "What this review exercised. **Every reported finding is backed by executed code**; a tool marked *not run* means that class of check was not performed.\n\n" +
      "| Check | Status |\n|-------|--------|\n" +
      coverageLine(input.coverage),
  );

  if (total > 0) {
    parts.push("## Findings");
    ordered.forEach((f, i) => parts.push(findingSection(f, i + 1)));
  }

  // Trail of Bits leads — cross-referenced against the executed findings so a reader
  // sees, at a glance, what was PROVEN vs what is an unproven lead vs what is
  // qualitative (no PoC can settle it). Directly answers "which of these did the
  // tool actually validate?".
  const tob = dedupTob(input.tobFindings ?? []);
  if (tob.length > 0) {
    const provable = tob.filter(t => t.pocable);
    const qualitative = tob.filter(t => !t.pocable);

    if (provable.length > 0) {
      parts.push("## Trail of Bits leads — validation status");
      parts.push(
        "ToB-methodology findings that a PoC *could* prove, cross-referenced against the executed findings above. " +
          "`✓ PoC-validated` = an executed PoC held; `○ unproven lead` = surfaced but no PoC validated it (needs manual follow-up).\n\n" +
          "| Status | Severity | Class | Finding |\n|--------|----------|-------|---------|\n" +
          [...provable]
            .sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
            .map(t => {
              const status = isProven(t, input.findings, input.target) ? "✓ PoC-validated" : "○ unproven lead";
              return `| ${status} | ${t.severity} | ${t.class} | ${t.title} |`;
            })
            .join("\n"),
      );
    }

    if (qualitative.length > 0) {
      parts.push("## Qualitative findings — human review required");
      parts.push(
        "Issues no Foundry PoC can settle (centralization, governance, upgradeability, spec/docs, code maturity). " +
          "They are **not** execution-validated and are surfaced here for manual judgement.\n\n" +
          qualitative
            .map(t => `- **[${t.severity}] ${t.title}** _(${t.class})_`)
            .join("\n"),
      );
    }
  }

  if (input.staticSignals && input.staticSignals.length > 0) {
    parts.push("## Appendix A — static-analysis signals (advisory, not findings)");
    parts.push(
      "Slither output used as recon context. These are **leads, not vulnerabilities** — a signal here without a corresponding finding above means the agent investigated it and could not prove exploitability.\n\n" +
        input.staticSignals
          .slice(0, 40)
          .map(s => `- [${s.impact}/${s.confidence}] \`${s.check}\` — ${s.description.split("\n")[0]}`)
          .join("\n"),
    );
  }

  parts.push("## Methodology");
  parts.push(
    "This review is execution-grounded: an LLM agent hypothesizes attacks, synthesizes Foundry PoCs, and runs them against a fork/harness. A finding exists only when a PoC extracts value or breaks an invariant **and** survives honest, bounded-capital pricing (flash fees charged, capital bounded, residuals independently priced). Static analysis (Slither) and property fuzzing (Foundry invariants / Echidna / Medusa) feed recon and seed hypotheses but are not themselves the deliverable. Route every finding to human triage before any action.",
  );

  return parts.join("\n\n") + "\n";
}
