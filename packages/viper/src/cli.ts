#!/usr/bin/env node
/**
 * Viper CLI — the operator surface for the orchestrator.
 *
 *   viper demo                 run the M0 skeleton loop end-to-end (mock, offline)
 *   viper review [--target T] [--models a,b] [--deep-fuzz] [--no-static]
 *   viper benchmark [--model M]                score a model on the internal benchmark
 *   viper report [--target T]                  write an audit report from the store
 *   viper registry [list]                      inspect the model registry
 *
 * `demo` needs no API keys or Foundry: it drives the whole plan-execute →
 * sandbox → reconcile → diff → report pipeline with the mock provider and a
 * clearly-labelled sandbox simulator, proving the control flow (build plan §8 M0).
 */

import fs from "node:fs";
import path from "node:path";
import { loadConfig, type ViperConfig } from "./config";
import { ModelRegistry } from "./gateway/registry";
import { FindingStore } from "./reporting/store";
import { ReviewRunner, makeJob, type RunnerDeps } from "./orchestrator/job";
import { HypothesisLedger } from "./orchestrator/ledger";
import { BenchmarkHarness } from "./benchmark/harness";
import { generateAuditReport } from "./reporting/audit-report";
import { isForgeAvailable } from "./sandbox/forge";
import { loadIssues } from "./ui/data";
import { loadTriage } from "./ui/triage";
import { publishSnapshot } from "./ui/publish";
import { ModelGateway } from "./gateway/gateway";
import { BudgetTracker } from "./gateway/budget";
import { clusterIssues, saveClusters, loadClusters, type ClusterStore } from "./ui/cluster";
import { isSlitherAvailable } from "./sandbox/slither";
import { defaultFuzzers } from "./sandbox/fuzzing";
import type { MockScript } from "./gateway/providers";
import type { ForgeRunResult } from "./sandbox/forge";
import type { ModelBuildMap, Target, ToolCoverage, TobFinding, TobReport } from "./types";
import { mergeBuilds } from "./util/merge";
import { log } from "./logger";

async function probeCoverage(hardhatDir: string): Promise<ToolCoverage> {
  const fuzzers = defaultFuzzers();
  const echidna = fuzzers.find(f => f.tool === "echidna");
  const medusa = fuzzers.find(f => f.tool === "medusa");
  const [forge, slither, echidnaOk, medusaOk] = await Promise.all([
    isForgeAvailable(hardhatDir),
    isSlitherAvailable(hardhatDir),
    echidna ? echidna.available(hardhatDir) : Promise.resolve(false),
    medusa ? medusa.available(hardhatDir) : Promise.resolve(false),
  ]);
  return { forge, slither, echidna: echidnaOk, medusa: medusaOk, halmos: false };
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a && a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    }
  }
  return flags;
}

function defaultTarget(): Target {
  return {
    label: "SwapCore@kairos",
    chainId: 8453,
    block: "latest",
    contracts: [
      { name: "SwapCore", addressOrPath: "SwapCore" },
      { name: "Admin", addressOrPath: "Admin" },
      { name: "Utils", addressOrPath: "lib/Utils.sol" },
      // Morpho Vault V2 integration — fence the adapters into the prompt as
      // first-class targets (redemption arbitrage on stale realAssets() marks,
      // allocate/deallocate + forceDeallocate penalty paths).
      { name: "KairosMarketAdapter", addressOrPath: "adapters/KairosMarketAdapter.sol" },
      { name: "KairosBuyerAdapter", addressOrPath: "adapters/KairosBuyerAdapter.sol" },
    ],
  };
}

function buildDeps(config: ViperConfig, extra: Partial<RunnerDeps> = {}): RunnerDeps {
  return {
    config,
    registry: ModelRegistry.load(config.dataDir),
    store: FindingStore.load(config.dataDir),
    ...extra,
  };
}

// --- demo scripting: a mock model + a labelled sandbox simulator ------------

const demoMockScript: MockScript = {
  hypothesize: () =>
    JSON.stringify([
      {
        class: "vest-cap-bypass",
        title: "NAV sandwich via mid-vest anchor ratchet",
        goal: "Deposit, move NAV up via a permissionless index update, and withdraw the inflated value before it vests.",
        rationale:
          "If a mid-vest top-up ratcheted the profit-vest anchor upward, fresh capital could exit above min(price, anchor). Analogous to Octane M-07.",
        citedFindings: ["OCT-M-07"],
        targetInvariant: "INV-VEST-CAP",
      },
    ]),
  synthesize: () =>
    [
      "// SPDX-License-Identifier: UNLICENSED",
      "pragma solidity 0.8.34;",
      'import { BaseTest } from "../../base/BaseTest.sol";',
      'import { console2 } from "forge-std/console2.sol";',
      "contract ViperDemoPoC is BaseTest {",
      "    function test_exploit() public {",
      "        // (demo) attack sequence stands in for a real NAV sandwich; the",
      "        // protocol call keeps it past the fabricated-markers guard.",
      "        try swapCore.updateMarketRateIndex(fixedMarketId) {} catch {}",
      '        console2.log("VIPER_TOKEN_DELTA", int256(500000000));',
      '        console2.log("VIPER_CAPITAL", uint256(1000000));',
      '        console2.log("VIPER_FLASH_NOTIONAL", uint256(0));',
      '        console2.log("VIPER_INVARIANT_BROKEN", true);',
      "        assertTrue(true);",
      "    }",
      "}",
    ].join("\n"),
};

/** Labelled simulator: stands in for `forge test` when the toolchain is absent. */
function demoSimulator(_source: string, _contractName: string): ForgeRunResult {
  return {
    available: false,
    compiled: true,
    ran: true,
    passed: true,
    gasUsed: 0,
    markers: {
      tokenDelta: "500000000",
      capital: "1000000",
      flashNotional: "0",
      invariantBroken: true,
    },
    diagnostics: "[SIMULATED] forge unavailable — demo control-flow only, not ground truth.",
  };
}

async function cmdDemo(config: ViperConfig): Promise<void> {
  log.info("running M0 skeleton demo (mock provider + labelled simulator — NOT ground truth)");
  const deps = buildDeps(config, {
    providerOpts: { mockScript: demoMockScript },
    simulator: demoSimulator,
  });
  const runner = new ReviewRunner(deps);
  const job = makeJob("manual", defaultTarget(), ["mock"], { budgetUsd: 5 });
  const result = await runner.runJob(job);
  // Simulation never produces a VALIDATED finding (that requires real Foundry
  // execution), so show the synthesized candidate to make the loop visible.
  const candidate = result.candidates[0];
  if (candidate) {
    const mode = candidate.result.simulated ? "SIMULATED (no Foundry)" : "real Foundry execution";
    console.log(`\n── Demo candidate — mock model, ${mode}; illustrative only, not a real discovery ──\n`);
    console.log(`[${candidate.hypothesis.class}] ${candidate.hypothesis.title}`);
    console.log(
      `sandbox: passed=${candidate.result.passed} simulated=${candidate.result.simulated} validated=${candidate.validated}`,
    );
    console.log("\nSynthesized PoC:\n" + candidate.poc);
  }
}

/** Parse a --budget flag safely: a non-finite or non-positive value (e.g. NaN
 *  from garbage input) would silently disable the cap, so fall back to the
 *  configured default instead. */
function parseBudget(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function selectModels(flags: Record<string, string>): string[] {
  // Explicit --models wins; otherwise --claude / --kimi / --grok / --openai pick a
  // backend (any combination → ensemble). Default is the local Claude Code CLI on
  // Opus (no API key). --openai needs OPENAI_API_KEY; --kimi needs VIPER_KIMI_API_KEY
  // (or ANTHROPIC_AUTH_TOKEN). See --models help / registry.
  if (flags.models) return flags.models.split(",").map(s => s.trim()).filter(Boolean);
  const models: string[] = [];
  if (flags.claude === "true") models.push("claude-code-opus");
  if (flags.kimi === "true") models.push("kimi3");
  if (flags.grok === "true") models.push("grok-cli");
  if (flags.openai === "true") models.push("openai");
  return models.length > 0 ? models : ["claude-code-opus"];
}

async function cmdReview(config: ViperConfig, flags: Record<string, string>): Promise<void> {
  const models = selectModels(flags);
  log.info("models", { models });
  const target = defaultTarget();
  if (flags.target) target.label = flags.target;

  // --clean: run in isolated state so prior findings/ledger/registry are IGNORED
  // (not loaded as context, not diffed, not persisted) and the report reflects ONLY
  // this run. The main .viper store is left untouched. (Committed VIPER-COVERED test
  // coverage still applies — it's read from test-foundry, independent of state.)
  let runConfig = config;
  if (flags.clean) {
    const isoDir = path.join(config.dataDir, "clean", new Date().toISOString().replace(/[:.]/g, "-"));
    runConfig = { ...config, dataDir: isoDir };
    log.info("clean run — isolated state; prior findings ignored and left untouched", { dataDir: isoDir });
  }

  const coverage = await probeCoverage(runConfig.hardhatDir);
  log.info("tool coverage", { ...coverage });

  const deps = buildDeps(runConfig);
  const runner = new ReviewRunner(deps);
  const job = makeJob("manual", target, models, {
    budgetUsd: parseBudget(flags.budget, runConfig.budget.perRunUsd),
    staticAnalysis: flags["no-static"] ? false : true,
    deepFuzz: flags["deep-fuzz"] === "true",
    maxHypotheses: parsePositiveInt(flags["max-hypotheses"]),
    maxIterations: parsePositiveInt(flags["max-iterations"]),
    maxTobLeads: parseNonNegativeInt(flags["max-tob-leads"]),
    maxHiCritLeads: parseNonNegativeInt(flags["max-hicrit-leads"]),
    concurrency: parsePositiveInt(flags["concurrency"]),
  });
  const result = await runner.runJob(job);

  // Auto-render the full audit report from the just-persisted results, so one
  // command gives discovery → deep audit → report. Opt out with --no-report.
  if (!flags["no-report"]) {
    const r = await buildAuditReport(runConfig, target.label, false, result.tobStatus, models, result.modelBuilds);
    console.log("\n" + r.markdown);
    log.info("audit report written", { path: r.path, findings: r.findings });
  }
}

/** Parse a positive-integer flag; undefined (→ use the default) on missing/garbage. */
function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Like parsePositiveInt but accepts 0 — for the lead CAPS, where 0 is a valid
 *  "disable promotion" value an operator must be able to set (`--max-tob-leads 0`,
 *  `--max-hicrit-leads 0`). parsePositiveInt would reject 0 and silently fall back
 *  to the default, re-enabling promotion the operator tried to turn off. */
export function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Build the full merged audit report (findings + ToB validation-status + coverage
 * + narrative appendix), write it to <dataDir>/audit-report-<date>.md, and return
 * the path + rendered markdown. Shared by `report` and the end of `review`.
 */
/** Filesystem-safe slug. */
function slug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "x";
}

async function buildAuditReport(
  config: ViperConfig,
  targetLabel: string,
  all: boolean,
  tobStatus?: { attempted: number; succeeded: number },
  modelSet?: string[],
  modelBuilds?: ModelBuildMap,
): Promise<{ path: string; markdown: string; findings: number }> {
  const store = FindingStore.load(config.dataDir);
  const findings = all ? store.all() : store.forTarget(targetLabel);
  const coverage = await probeCoverage(config.hardhatDir);
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  // Prefer the run's model set (accurate even with 0 findings); else derive from findings.
  const findingModels = [...new Set(findings.flatMap(f => f.modelsFoundBy))];
  const models = modelSet && modelSet.length > 0 ? modelSet : findingModels;

  const tobFindings = collectTobFindings(config.dataDir, all ? undefined : targetLabel);
  // Ledger coverage is per-target. With --all the findings span every target, so a
  // single-target coverage number would be internally inconsistent — omit it then.
  const ledgerCoverage = all ? undefined : HypothesisLedger.load(config.dataDir).coverage(targetLabel);

  const md = generateAuditReport({
    title: `KairosSwap Security Review — ${targetLabel}`,
    target: targetLabel,
    date,
    models,
    // The run's own resolution when we have it; otherwise fall back to what the
    // stored findings recorded, so `viper report` (no run) still names builds.
    modelBuilds:
      modelBuilds ?? findings.reduce<ModelBuildMap | undefined>((acc, f) => mergeBuilds(acc, f.modelBuilds), undefined),
    methodologyVersion: "threat-model v1",
    findings,
    coverage,
    tobFindings,
    ledgerCoverage: ledgerCoverage && ledgerCoverage.distinct > 0 ? ledgerCoverage : undefined,
    tobStatus,
  });

  const full = md + collectTobReports(config.dataDir, all ? undefined : targetLabel);
  fs.mkdirSync(config.dataDir, { recursive: true });
  // Full timestamp + target + models so multiple same-day runs don't overwrite each
  // other. e.g. audit-report-swapcore-kairos-claude-code-opus_grok-cli-2026-07-15T01-13-51-150Z.md
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const targetPart = all ? "all-targets" : slug(targetLabel);
  const modelsPart = models.length > 0 ? slug(models.join("_")) : "no-models";
  const out = path.join(config.dataDir, `audit-report-${targetPart}-${modelsPart}-${stamp}.md`);
  fs.writeFileSync(out, full);
  return { path: out, markdown: full, findings: findings.length };
}

async function cmdReport(config: ViperConfig, flags: Record<string, string>): Promise<void> {
  const targetLabel = flags.target ?? "SwapCore@kairos";
  const r = await buildAuditReport(config, targetLabel, Boolean(flags.all));
  console.log(r.markdown);
  log.info("audit report written", { path: r.path, findings: r.findings });
}

/** Load ToB artifacts (the `.json` indexes), filtered by the EXACT `target` field
 *  stored inside each artifact — NOT a filename prefix, which would let target
 *  `foo` match `foo-bar`'s files (and slugs can contain hyphens, so no filename
 *  separator is safe). Returns each report plus its file basename. */
export function loadTobArtifacts(dataDir: string, targetLabel?: string): Array<{ report: TobReport; base: string }> {
  const dir = path.join(dataDir, "reports");
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter(f => f.startsWith("tob-") && f.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Array<{ report: TobReport; base: string }> = [];
  for (const f of files.sort()) {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as TobReport;
      if (targetLabel && report.target !== targetLabel) continue; // exact target match
      out.push({ report, base: f.replace(/\.json$/, "") });
    } catch {
      /* skip unreadable/malformed */
    }
  }
  return out;
}

/** Structured ToB findings for a target (or all when `targetLabel` is undefined). */
function collectTobFindings(dataDir: string, targetLabel?: string): TobFinding[] {
  return loadTobArtifacts(dataDir, targetLabel).flatMap(a => (Array.isArray(a.report.findings) ? a.report.findings : []));
}

/** Render the ToB companion narratives (each artifact's sibling `.md`) as an appendix. */
function collectTobReports(dataDir: string, targetLabel?: string): string {
  const arts = loadTobArtifacts(dataDir, targetLabel);
  if (arts.length === 0) return "";
  const parts = [`\n\n---\n\n# Appendix — Trail of Bits companion reports\n`,
    `_Qualitative ToB-methodology audit per model. Findings here are LEADS; the execution-validated findings are above._\n`];
  for (const a of arts) {
    try {
      const md = fs.readFileSync(path.join(dataDir, "reports", `${a.base}.md`), "utf8");
      parts.push(`\n<details>\n<summary>${a.base}.md</summary>\n\n${md}\n\n</details>\n`);
    } catch {
      /* the .md may be absent; skip */
    }
  }
  return parts.join("\n");
}

async function cmdBenchmark(config: ViperConfig, flags: Record<string, string>): Promise<void> {
  const model = flags.model ?? "mock";
  // No injected simulator: the benchmark must score against REAL execution, not
  // synthetic passing results. Without Foundry, PoCs cannot validate, so scores
  // honestly reflect zero detection rather than fabricated numbers.
  const coverage = await probeCoverage(config.hardhatDir);
  if (!coverage.forge) {
    log.warn("forge unavailable — benchmark cannot execute PoCs; scores reflect no real detections (NOT ground truth)");
  }
  const deps = buildDeps(config, { providerOpts: { mockScript: demoMockScript } });
  const runner = new ReviewRunner(deps);
  const harness = new BenchmarkHarness(deps.registry);
  const at = new Date().toISOString();
  const { scores, decision } = await harness.benchmarkAndGate(model, runner.caseRunner(), at);
  deps.registry.save(config.dataDir);
  console.log(`\nBenchmark scores for ${model}:`);
  console.log(`  detection: ${(scores.detection * 100).toFixed(1)}%`);
  console.log(`  false-positive rate: ${(scores.fp * 100).toFixed(1)}%`);
  console.log(`  mean iters-to-PoC: ${scores.iters.toFixed(2)}`);
  console.log(`  mean $ / case: $${scores.cost.toFixed(4)}`);
  console.log(`  promotion: ${decision.promote ? "PROMOTED" : "held"} — ${decision.reason}`);
}

function cmdRegistry(config: ViperConfig): void {
  const registry = ModelRegistry.load(config.dataDir);
  console.log("Model registry:");
  for (const e of registry.all()) {
    const s = e.scores ? ` det=${(e.scores.detection * 100).toFixed(0)}% fp=${(e.scores.fp * 100).toFixed(0)}%` : "";
    console.log(`  ${e.status.padEnd(10)} ${e.name.padEnd(20)} ${e.provider}/${e.modelId}${s}`);
  }
}

/** Run the root-cause clustering pass over the current board and persist clusters.json. */
async function runClustering(config: ViperConfig, model: string, concurrency?: number): Promise<ClusterStore> {
  const registry = ModelRegistry.load(config.dataDir);
  const gateway = new ModelGateway(registry, new BudgetTracker(config.budget.perRunUsd), {}, concurrency ?? 4);
  const issues = loadIssues(config.dataDir, loadTriage(config.dataDir));
  const complete = async (system: string, user: string): Promise<string> =>
    (await gateway.complete(model, { system, messages: [{ role: "user", content: user }], maxTokens: 4000 })).response.text;
  const store = await clusterIssues(issues, complete, { model, at: new Date().toISOString() });
  saveClusters(config.dataDir, store);
  return store;
}

async function cmdDedup(config: ViperConfig, flags: Record<string, string>): Promise<void> {
  const model = flags.model ?? "claude-code-opus";
  const issues = loadIssues(config.dataDir, loadTriage(config.dataDir));
  if (issues.length === 0) {
    console.log("No issues to cluster — run a review first (viper review …).");
    return;
  }
  console.log(`Clustering ${issues.length} issues by root cause via ${model} … (one model call)`);
  const store = await runClustering(config, model, parsePositiveInt(flags.concurrency));
  const multi = store.clusters.filter(c => c.memberIds.length > 1);
  console.log(
    `✓ ${issues.length} issues → ${store.clusters.length} root-cause clusters ` +
      `(${multi.length} group ≥2 findings; ${issues.length - store.clusters.length} collapsed). Saved clusters.json.`,
  );
  for (const c of multi.slice(0, 10)) console.log(`  [${c.severity[0].toUpperCase()}] ${c.canonicalTitle} — ${c.memberIds.length} findings`);
}

/** Export a static snapshot of the board (issues + reports + prompts + clusters) into a
 *  committable dir. Commit + PR to dev to update the hosted Amplify board. */
function cmdPublish(config: ViperConfig, flags: Record<string, string>): void {
  const outDir = flags.out ? path.resolve(flags.out) : path.join(config.repoRoot, "packages", "viper", "data", "published");
  const summary = publishSnapshot(config.dataDir, outDir, config.repoRoot, new Date().toISOString());
  console.log(`✓ published ${summary.issues} issues, ${summary.reports} reports, ${summary.clusters} clusters`);
  console.log(`  → ${summary.outDir}`);
  console.log("  Commit these files and open a PR to dev; Amplify redeploys the board on merge.");
}

async function cmdUi(config: ViperConfig, flags: Record<string, string>): Promise<void> {
  const port = parsePositiveInt(flags.port);
  const { startUiServer } = await import("./ui/server");
  const issues = loadIssues(config.dataDir, loadTriage(config.dataDir));
  const open = issues.filter(i => i.triage === "open").length;
  const validated = issues.filter(i => i.kind === "validated").length;
  // Inject the clustering runner so the board's "re-cluster" button can trigger the
  // LLM pass without the server importing the whole gateway stack.
  const dedupModel = flags.model ?? "claude-code-opus";
  const { port: bound } = await startUiServer({
    config,
    port,
    runDedup: () => runClustering(config, dedupModel, parsePositiveInt(flags.concurrency)),
  });
  console.log("");
  console.log("  \x1b[36m▓▒░ VIPER TRIAGE ░▒▓\x1b[0m");
  console.log(`  \x1b[1mhttp://localhost:${bound}\x1b[0m`);
  console.log(`  ${issues.length} issues (${validated} validated, ${issues.length - validated} leads) · ${open} open · from ${config.dataDir}`);
  console.log("  Ctrl-C to stop.");
  // Keep the process alive until interrupted.
  await new Promise<void>(() => {});
}

/** Load the package `.env` into process.env (best-effort, no dependency).
 *  Node >= 20.18 ships `process.loadEnvFile`; a missing file or old runtime is a
 *  no-op. `loadEnvFile` does NOT override vars already present in the environment,
 *  so an explicit `OPENAI_API_KEY=… viper …` still wins over the .env file. */
function loadDotenv(): void {
  const envPath = path.resolve(__dirname, "..", ".env");
  const load = (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile;
  if (typeof load !== "function") return;
  try {
    load(envPath);
  } catch {
    /* no .env file, or unreadable — run on real env / CLI-exported vars only */
  }
}

async function main(): Promise<void> {
  loadDotenv();
  const [, , command, ...rest] = process.argv;
  const flags = parseFlags(rest);
  const config = loadConfig();

  switch (command) {
    case "demo":
      await cmdDemo(config);
      break;
    case "review":
      await cmdReview(config, flags);
      break;
    case "benchmark":
      await cmdBenchmark(config, flags);
      break;
    case "report":
      await cmdReport(config, flags);
      break;
    case "registry":
      cmdRegistry(config);
      break;
    case "ui":
      await cmdUi(config, flags);
      break;
    case "dedup":
      await cmdDedup(config, flags);
      break;
    case "publish":
      cmdPublish(config, flags);
      break;
    default:
      console.log("Usage: viper <demo|review|benchmark|report|registry|ui> [flags]");
      console.log("  demo                          run the M0 skeleton loop (offline, mock)");
      console.log("  review  [--claude|--kimi|--grok|--openai] [--models a,b] [--target T] [--budget N] [--deep-fuzz] [--no-static]");
      console.log("            --claude  use the local Claude Code CLI (default = Opus; no API key)");
      console.log("            --kimi    use Kimi K3 via the Claude Code CLI redirected to Moonshot");
      console.log("                      (needs VIPER_KIMI_API_KEY or ANTHROPIC_AUTH_TOKEN; VIPER_KIMI_MODEL to pick a model)");
      console.log("            --grok    use the local Grok CLI");
      console.log("            --openai  use the OpenAI API (needs OPENAI_API_KEY; VIPER_OPENAI_MODEL to pick a model)");
      console.log("            --models  explicit registry models, e.g. claude-code-fable,grok-cli,openai,kimi3");
      console.log("            --max-hypotheses N   attack ideas to pursue per model (default 6; deeper = costlier)");
      console.log("            --max-iterations N   PoC refine attempts per hypothesis (default 5)");
      console.log("            --max-tob-leads N    ceiling on promoted medium/low ToB leads (default 20)");
      console.log("            --max-hicrit-leads N safety cap on high/critical ToB leads (default 50; never binds for a real report)");
      console.log("            --concurrency N      max model calls in flight, across all models+hypotheses (default 4)");
      console.log("            --clean              isolated run: ignore prior findings/ledger, report only this run, don't touch .viper");
      console.log("            --no-report          skip auto-printing the full audit report at the end");
      console.log("  benchmark [--model M]");
      console.log("  report  [--target T] [--all]  write an audit report from the finding store");
      console.log("  registry                      list models");
      console.log("  ui      [--port N]            local triage UI over the .viper artifacts (default port 4310)");
      console.log("  dedup   [--model M]           cluster board findings by root cause (LLM); writes clusters.json");
      console.log("  publish [--out DIR]           export a static board snapshot (commit + PR to dev to update the hosted board)");
      if (command && command !== "help") process.exitCode = 2;
  }
}

// Only run the CLI when executed directly — importing this module (e.g. from a
// test, to reuse loadTobArtifacts) must not trigger the command dispatcher.
if (require.main === module) {
  main().catch(err => {
    log.error("viper failed", { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  });
}
