/**
 * Reporting sinks (§3G).
 *
 * Emits only new/changed VALIDATED findings, each with its PoC, severity, and
 * suggested fix, to console / Slack / a GitHub-issue-ready markdown body. Slack
 * goes over an incoming-webhook via global fetch (no SDK dependency). Findings
 * are routed to a human before any action (§2.9, alert-first §1).
 */

import type { Finding, ReviewResult } from "../types";
import type { ViperConfig } from "../config";
import { log } from "../logger";

const SEV_EMOJI: Record<Finding["severity"], string> = {
  critical: "🔴",
  high: "🟠",
  medium: "🟡",
  low: "🔵",
  informational: "⚪",
};

export function consoleSummary(result: ReviewResult): string {
  const lines: string[] = [];
  lines.push(`─ Viper review ${result.jobId} · ${result.target}`);
  lines.push(`  models: ${result.modelSet.join(", ")} · spend: $${result.usdSpent.toFixed(4)}`);
  lines.push(
    `  candidates: ${result.candidates.length} · validated: ${result.validatedFindings.length} · new/changed: ${result.newOrChanged.length}`,
  );
  if (result.newOrChanged.length === 0) {
    lines.push("  ✓ no new or changed validated findings");
  }
  for (const f of result.newOrChanged) {
    const priced = f.profitDelta ? `net ${f.profitDelta}${f.honestPriced ? " (honest)" : ""}` : "invariant";
    lines.push(`  ${SEV_EMOJI[f.severity]} [${f.severity}] ${f.class}: ${f.title} — ${priced}`);
    lines.push(`     found by: ${f.modelsFoundBy.join(", ")}${f.brokenInvariant ? ` · breaks ${f.brokenInvariant}` : ""}`);
  }
  return lines.join("\n");
}

/** GitHub-issue-ready markdown for one finding (human files it; alert-first). */
export function githubIssueBody(f: Finding): string {
  return [
    `## ${SEV_EMOJI[f.severity]} ${f.title}`,
    "",
    `- **Severity:** ${f.severity}`,
    `- **Class:** ${f.class}`,
    `- **Target:** ${f.target} @ block ${f.block}`,
    f.brokenInvariant ? `- **Breaks invariant:** ${f.brokenInvariant}` : "",
    f.profitDelta ? `- **Net extracted (honest-priced=${f.honestPriced}):** ${f.profitDelta}` : "",
    `- **Found by:** ${f.modelsFoundBy.join(", ")}`,
    "",
    "### Description",
    f.description,
    "",
    f.suggestedFix ? `### Suggested fix\n${f.suggestedFix}\n` : "",
    "### Proof of concept (Foundry)",
    "```solidity",
    f.poc || "// (no PoC recorded)",
    "```",
    "",
    "_Reported by Kairos Viper Bot — execution-validated. Route to human triage before any action._",
  ]
    .filter(Boolean)
    .join("\n");
}

function slackBlocks(result: ReviewResult): unknown {
  const header = `Viper: ${result.newOrChanged.length} new/changed finding(s) on ${result.target}`;
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: header } },
  ];
  for (const f of result.newOrChanged) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${SEV_EMOJI[f.severity]} *[${f.severity}] ${f.class}*: ${f.title}\nfound by ${f.modelsFoundBy.join(", ")}${
          f.brokenInvariant ? ` · breaks \`${f.brokenInvariant}\`` : ""
        }`,
      },
    });
  }
  return { blocks };
}

/** Dispatch a review result to the configured sinks. Returns which sinks fired. */
export async function dispatch(result: ReviewResult, config: ViperConfig): Promise<string[]> {
  const fired: string[] = [];

  // Console is always on.
  // eslint-disable-next-line no-console
  console.log(consoleSummary(result));
  fired.push("console");

  if (config.reporting.consoleOnly || result.newOrChanged.length === 0) return fired;

  if (config.reporting.slackWebhookUrl) {
    try {
      const res = await fetch(config.reporting.slackWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(slackBlocks(result)),
      });
      if (res.ok) fired.push("slack");
      else log.warn("slack dispatch failed", { status: res.status });
    } catch (err) {
      log.warn("slack dispatch error", { error: String(err) });
    }
  }

  return fired;
}
