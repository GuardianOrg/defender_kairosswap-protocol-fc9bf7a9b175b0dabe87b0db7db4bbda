/**
 * Review job runner (§3A → wires B/C/D/E/G together).
 *
 * Assembles the gateway (shared budget across the model set), knowledge base,
 * validation sandbox, and engine; runs the plan-execute loop per model;
 * reconciles findings across models (ensemble consensus, §2.6); diffs against
 * stored history; and dispatches only new/changed validated findings. This is
 * the M0 skeleton end-to-end (§8 M0) and the seam the scheduler drives.
 */

import fs from "node:fs";
import path from "node:path";
import type { BenchmarkCase, CandidateFinding, Finding, ReviewJob, ReviewResult, StaticFinding, Target, TobReport } from "../types";
import type { ViperConfig } from "../config";
import { ModelGateway } from "../gateway/gateway";
import { BudgetTracker, BudgetExceededError } from "../gateway/budget";
import { ModelRegistry } from "../gateway/registry";
import { reconcile } from "../gateway/consensus";
import type { ProviderFactoryOptions } from "../gateway/providers";
import { KnowledgeBase, type ExternalFindingResolver } from "../knowledge/kb";
import { ValidationSandbox, type Simulator } from "../sandbox/sandbox";
import { AgentTools } from "../engine/tools";
import { ReviewEngine } from "../engine/engine";
import { FindingStore } from "../reporting/store";
import { HypothesisLedger } from "./ledger";
import { dispatch } from "../reporting/report";
import { isHighOrCritical } from "../reporting/severity";
import * as ui from "../ui";
import type { CaseRunOutcome } from "../benchmark/harness";
import { log } from "../logger";

export interface RunnerDeps {
  config: ViperConfig;
  registry: ModelRegistry;
  store: FindingStore;
  providerOpts?: ProviderFactoryOptions;
  simulator?: Simulator;
  externalResolver?: ExternalFindingResolver;
}

export class ReviewRunner {
  constructor(private readonly deps: RunnerDeps) {}

  private contractsDir(): string {
    return path.join(this.deps.config.hardhatDir, "contracts");
  }

  private async buildSandbox(): Promise<ValidationSandbox> {
    return ValidationSandbox.create({
      hardhatDir: this.deps.config.hardhatDir,
      // Generated PoCs land in an isolated, gitignored dir — never the shared suite.
      testDir: path.join(this.deps.config.hardhatDir, "test-foundry", "viper", "generated"),
      simulator: this.deps.simulator,
    });
  }

  /** Run a full review job across its model set and report. */
  async runJob(job: ReviewJob): Promise<ReviewResult> {
    const startedAt = new Date().toISOString();
    const { config, registry, store } = this.deps;
    ui.banner(job.target.label, job.modelSet);

    // Guard against a non-finite job budget (a NaN would make Math.min NaN and
    // disable the cap); fall back to the configured per-run ceiling.
    const requested = Number.isFinite(job.budgetUsd) && job.budgetUsd > 0 ? job.budgetUsd : config.budget.perRunUsd;
    const budget = new BudgetTracker(Math.min(requested, config.budget.perRunUsd));
    const gateway = new ModelGateway(registry, budget, this.deps.providerOpts, job.concurrency);
    const sandbox = await this.buildSandbox();
    const kb = new KnowledgeBase({
      knowledgeDir: config.knowledgeDir,
      internalHistory: store.all(),
      externalResolver: this.deps.externalResolver,
      architectureDocPath: path.join(config.hardhatDir, "ARCHITECTURE.md"),
    });
    const tools = new AgentTools({
      contractsDir: this.contractsDir(),
      hardhatDir: config.hardhatDir,
      kb,
      sandbox,
      recordFinding: (f: Finding) => log.debug("record_finding tool", { id: f.id }),
      scope: config.scope,
    });
    const ledger = HypothesisLedger.load(config.dataDir);
    const engine = new ReviewEngine(gateway, kb, tools, undefined, ledger, config.scope);

    if (!sandbox.forgeAvailable) {
      log.warn("forge unavailable — PoCs will run in labelled simulation, NOT ground truth");
    }

    const allFindings: Finding[] = [];
    const allCandidates: CandidateFinding[] = [];
    let staticSignals: StaticFinding[] = [];
    const tobReports: TobReport[] = [];
    let tobAttempted = 0;
    // Models run CONCURRENTLY (each drives its own hypotheses concurrently too); the
    // gateway's global semaphore bounds total model calls in flight to job.concurrency,
    // so the fan-out throttles instead of spawning every CLI subprocess at once. Each
    // model is isolated — one failing (auth, provider error, budget) never sinks the
    // others. Promise.all resolves its array in INPUT (modelSet) order regardless of
    // which finished first, so we AGGREGATE below in that deterministic order — the
    // findings' order (and hence reconcile + first-catch registry credit) does not
    // depend on race timing.
    const perModel = await Promise.all(
      job.modelSet.map(async model => {
        try {
          const result = await engine.run(job, model, {
            // TRANSPARENCY: persist each model's ToB report the MOMENT it is produced —
            // before the long validation phase — so it survives a killed run and the
            // operator can read it while validation proceeds.
            onTobReport: report => {
              // The ToB pass has already answered by now, so the alias→build
              // resolution for this model is known and stamped on the artifact.
              const full: TobReport = {
                model,
                modelBuild: gateway.build(model)?.model,
                target: job.target.label,
                at: startedAt,
                ...report,
              };
              const [p] = writeTobReports(config, job.target, [full], startedAt);
              if (p) log.info("Trail of Bits report saved (before validation)", { model, path: p });
            },
          });
          return { model, result };
        } catch (err) {
          // Budget exhaustion no longer needs a hard "break" — once the cap is hit the
          // gateway fast-fails every subsequent call, so in-flight work drains quickly.
          if (err instanceof BudgetExceededError) {
            log.warn("budget cap hit — remaining calls will fast-fail", { model, spent: err.spentUsd });
          } else {
            log.error("model run failed", { model, error: String(err) });
          }
          return null;
        }
      }),
    );
    // Deterministic aggregation in modelSet order (NOT completion order).
    for (const entry of perModel) {
      if (!entry) continue;
      const { model, result } = entry;
      allCandidates.push(...result.candidates);
      allFindings.push(...result.findings);
      if (result.staticSignals.length > staticSignals.length) staticSignals = result.staticSignals;
      if (result.tobAttempted) tobAttempted += 1;
      if (result.tobReport) {
        tobReports.push({
          model,
          modelBuild: gateway.build(model)?.model,
          target: job.target.label,
          at: startedAt,
          ...result.tobReport,
        });
      }
    }
    if (tobReports.length > 0) log.info("tob reports persisted", { count: tobReports.length });

    const validated = reconcile(allFindings);
    const diff = store.diff(validated);
    const newOrChanged = [...diff.new, ...diff.changed];

    // Credit first-catch provenance (§5.5) for genuinely new findings.
    for (const f of diff.new) {
      const first = f.modelsFoundBy[0];
      if (first) registry.creditFirstCatch(first, f.id);
    }

    store.upsertAll(validated);
    store.save(config.dataDir);
    registry.save(config.dataDir);
    ledger.save(config.dataDir);
    const coverage = ledger.coverage(job.target.label);
    log.info("hypothesis coverage", coverage);

    const result: ReviewResult = {
      jobId: job.id,
      target: job.target.label,
      modelSet: job.modelSet,
      candidates: allCandidates,
      validatedFindings: validated,
      newOrChanged,
      staticSignals,
      tobStatus: { attempted: tobAttempted, succeeded: tobReports.length },
      modelBuilds: Object.fromEntries(
        Object.entries(gateway.modelBuilds).map(([alias, b]) => [alias, [b.model]]),
      ),
      usdSpent: budget.spent,
      startedAt,
      finishedAt: new Date().toISOString(),
    };

    const tobHighCritical = tobReports.reduce((n, r) => n + r.findings.filter(f => isHighOrCritical(f.severity)).length, 0);
    ui.verdict({
      validated: validated.length,
      newOrChanged: newOrChanged.length,
      spentUsd: budget.spent,
      tob: { attempted: tobAttempted, succeeded: tobReports.length, highCritical: tobHighCritical },
    });

    await dispatch(result, config);
    return result;
  }

  /**
   * Case runner for the benchmark harness — runs one model over one case with an
   * isolated budget. Reuses the same assembly so benchmark and production paths
   * exercise identical code.
   */
  caseRunner() {
    return async (model: string, testCase: BenchmarkCase): Promise<CaseRunOutcome> => {
      const { config, registry } = this.deps;
      const budget = new BudgetTracker(config.budget.perRunUsd);
      const gateway = new ModelGateway(registry, budget, this.deps.providerOpts);
      const sandbox = await this.buildSandbox();
      const kb = new KnowledgeBase({ knowledgeDir: config.knowledgeDir, externalResolver: this.deps.externalResolver, architectureDocPath: path.join(config.hardhatDir, "ARCHITECTURE.md") });
      const tools = new AgentTools({
        contractsDir: this.contractsDir(),
        hardhatDir: config.hardhatDir,
        kb,
        sandbox,
        recordFinding: () => {},
        scope: config.scope,
      });
      const engine = new ReviewEngine(gateway, kb, tools);

      const job = benchmarkJob(testCase, [model], config.budget.perRunUsd);
      try {
        const { findings, candidates } = await engine.run(job, model);
        return { findings, candidates, usdSpent: budget.spent };
      } catch (err) {
        if (!(err instanceof BudgetExceededError)) log.error("case run failed", { model, case: testCase.id, error: String(err) });
        return { findings: [], candidates: [], usdSpent: budget.spent };
      }
    };
  }
}

/** Slugify a label/model into a filesystem-safe token. */
function slug(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "x";
}

/**
 * Write each model's Trail of Bits report to `<dataDir>/reports/` as a pair: the
 * narrative markdown (`tob-<target>-<model>-<date>.md`) and the structured finding
 * index (`.json`, a `TobReport`) that the report merge cross-references against the
 * execution-validated findings to tag each ToB lead PoC-validated / unproven /
 * qualitative. Returns the markdown paths written.
 */
export function writeTobReports(
  config: ViperConfig,
  target: Target,
  reports: TobReport[],
  startedAtIso: string,
): string[] {
  if (reports.length === 0) return [];
  const dir = path.join(config.dataDir, "reports");
  fs.mkdirSync(dir, { recursive: true });
  const date = startedAtIso.slice(0, 10);
  // Full start-time stamp so multiple same-day runs for the same target/model
  // don't overwrite each other's evidence (report --all reads every artifact).
  const stamp = startedAtIso.replace(/[:.]/g, "-");
  const paths: string[] = [];
  for (const r of reports) {
    const base = `tob-${slug(target.label)}-${slug(r.model)}-${stamp}`;
    const mdFile = path.join(dir, `${base}.md`);
    const header =
      `<!-- Trail of Bits-style companion report — model: ${r.model}, target: ${target.label}, ${startedAtIso}.\n` +
      `Findings here are LEADS; execution-validated findings live in the store (viper report). -->\n\n` +
      `# Trail of Bits Audit Report — ${target.label}\n_model: ${r.model} · ${date}_\n\n`;
    fs.writeFileSync(mdFile, header + r.markdown + "\n");
    fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify(r, null, 2));
    paths.push(mdFile);
  }
  return paths;
}

export function makeJob(
  trigger: ReviewJob["trigger"],
  target: Target,
  modelSet: string[],
  opts: Partial<Pick<ReviewJob, "budgetUsd" | "maxIterations" | "maxHypotheses" | "maxTobLeads" | "maxHiCritLeads" | "staticAnalysis" | "deepFuzz" | "concurrency">> = {},
): ReviewJob {
  return {
    id: `job-${trigger}-${Date.now().toString(36)}`,
    trigger,
    target,
    modelSet,
    budgetUsd: opts.budgetUsd ?? 25,
    maxIterations: opts.maxIterations ?? 5,
    maxHypotheses: opts.maxHypotheses ?? 6,
    // Bound promoted medium/low ToB leads (operator ceiling; untrusted ToB output
    // can't force unbounded loops).
    maxTobLeads: opts.maxTobLeads ?? 20,
    // EVERY high/critical is investigated; this is only a safety valve against a
    // degenerate/compromised ToB response. 50 is far above any real audit's
    // high/critical count, so it never binds in practice (and truncation is logged).
    maxHiCritLeads: opts.maxHiCritLeads ?? 50,
    // Concurrent model calls in flight (global). 4 balances wall-time against the
    // load of that many heavy CLI subprocesses; raise with --concurrency on a big box.
    concurrency: opts.concurrency ?? 4,
    staticAnalysis: opts.staticAnalysis,
    deepFuzz: opts.deepFuzz,
    createdAt: new Date().toISOString(),
  };
}

function benchmarkJob(testCase: BenchmarkCase, modelSet: string[], budgetUsd: number): ReviewJob {
  return {
    id: `bench-${testCase.id}`,
    trigger: "manual",
    target: testCase.target,
    modelSet,
    budgetUsd,
    maxIterations: 5,
    maxHypotheses: 4,
    maxTobLeads: 0, // benchmark measures the model on fixed cases — no ToB-lead promotion
    maxHiCritLeads: 0, // benchmark: no ToB promotion at all (measure the model, not tools)
    concurrency: 4,
    // Keep the benchmark fast + deterministic: measure the model, not the tools.
    staticAnalysis: false,
    deepFuzz: false,
    createdAt: new Date().toISOString(),
  };
}
