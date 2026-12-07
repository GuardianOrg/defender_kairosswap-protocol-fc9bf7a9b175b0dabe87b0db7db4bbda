/**
 * Static snapshot publisher for the hosted triage board.
 *
 * The local board reads the `.viper` artifacts directly off disk. The hosted board
 * (Amplify) can't — `.viper` is gitignored runtime state and Amplify only sees the repo.
 * So `viper publish` exports a self-contained, committable snapshot the SPA fetches as
 * static `/data/*` files: the merged issue list, the reports, the precomputed agent
 * prompts, and the cluster overlay.
 *
 * Triage state is deliberately NOT included — on the hosted board it is live, owned by
 * the S3-backed triage Lambda, so issues are exported with an EMPTY triage overlay
 * (everything `open`). The client re-applies live triage on top at read time.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadIssues, loadReports, readReportMarkdown, composeAgentPrompt } from "./data";
import { loadClusters } from "./cluster";

export interface PublishSummary {
  outDir: string;
  issues: number;
  reports: number;
  clusters: number;
}

/** Best-effort short commit sha for the manifest; undefined outside a git checkout. */
function gitShortSha(repoRoot: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * Export a static board snapshot from `dataDir` into `outDir` (cleared first).
 * `repoRoot` is only used to stamp the manifest with the current commit.
 */
export function publishSnapshot(dataDir: string, outDir: string, repoRoot: string, at: string): PublishSummary {
  // Empty triage overlay: the hosted board applies live triage from the Lambda, so the
  // snapshot must not bake in whatever happens to be in the local triage.json.
  const issues = loadIssues(dataDir, {});
  const reports = loadReports(dataDir);
  const clusters = loadClusters(dataDir) ?? { at: "", model: "", clusters: [] };

  if (issues.length === 0 && reports.length === 0) {
    throw new Error(`no findings or reports under ${dataDir} — run \`viper review\` first`);
  }

  // Clear + recreate so a re-publish never leaves a stale report .md behind.
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "reports"), { recursive: true });

  writeJson(path.join(outDir, "issues.json"), { issues });
  writeJson(path.join(outDir, "reports.json"), { reports });
  writeJson(path.join(outDir, "clusters.json"), clusters);

  // Precompute the copy-prompt payloads (composeAgentPrompt is pure) so the hosted board
  // needs no server to build them. Fetched lazily by the SPA on first copy.
  const prompts: Record<string, string> = {};
  for (const issue of issues) prompts[issue.id] = composeAgentPrompt(issue);
  writeJson(path.join(outDir, "prompts.json"), { prompts });

  for (const r of reports) {
    const md = readReportMarkdown(dataDir, r.id);
    if (md !== undefined) fs.writeFileSync(path.join(outDir, "reports", `${r.id}.md`), md);
  }

  writeJson(path.join(outDir, "manifest.json"), {
    publishedAt: at,
    git: gitShortSha(repoRoot),
    counts: { issues: issues.length, reports: reports.length },
  });

  return { outDir, issues: issues.length, reports: reports.length, clusters: clusters.clusters.length };
}
