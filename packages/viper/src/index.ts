/**
 * Kairos Viper Bot — public API surface.
 *
 * A scheduled, execution-grounded AI security reviewer for KairosSwap. See
 * README.md for the architecture (§3) and milestone map (§8). Two load-bearing
 * properties: the model is a swappable component (gateway + registry), and the
 * durable asset is the methodology (knowledge base).
 */

export * from "./types";
export { loadConfig, type ViperConfig } from "./config";

// Gateway (B) — model as a swappable component.
export { ModelGateway } from "./gateway/gateway";
export { ModelRegistry, SEED_REGISTRY } from "./gateway/registry";
export { BudgetTracker, BudgetExceededError } from "./gateway/budget";
export { reconcile, consensusFindings, findingKey } from "./gateway/consensus";
export { createProvider, MockProvider, AnthropicProvider, type MockScript } from "./gateway/providers";
export type { ModelProvider, CompletionRequest, CompletionResponse } from "./gateway/provider";

// Knowledge base (C) — the durable asset.
export { KnowledgeBase } from "./knowledge/kb";
export { INVARIANT_CATALOG, invariantById } from "./knowledge/invariants";
export { PLAYBOOK } from "./knowledge/playbook";
export { SEED_FINDINGS } from "./knowledge/findings-seed";

// Engine (D) — plan-execute loop.
export { ReviewEngine } from "./engine/engine";
export { AgentTools } from "./engine/tools";

// Sandbox (E) — ground truth.
export { ValidationSandbox } from "./sandbox/sandbox";
export { priceOutcome, DEFAULT_PRICING } from "./sandbox/pricing";
export { runSlither, parseSlitherJson, isSlitherAvailable, renderStaticSignals } from "./sandbox/slither";
export {
  defaultFuzzers,
  FoundryInvariantFuzzer,
  EchidnaFuzzer,
  MedusaFuzzer,
  type PropertyFuzzer,
} from "./sandbox/fuzzing";

// Benchmark (F).
export { BenchmarkHarness, type CaseRunner, type CaseRunOutcome } from "./benchmark/harness";
export { BENCHMARK_CASES } from "./benchmark/cases";

// Reporting (G).
export { FindingStore } from "./reporting/store";
export { dispatch, consoleSummary, githubIssueBody } from "./reporting/report";
export { generateAuditReport, type AuditReportInput } from "./reporting/audit-report";

// Orchestrator (A).
export { ReviewRunner, makeJob } from "./orchestrator/job";
export { Scheduler, WEEKLY_CRON } from "./orchestrator/scheduler";

// Safety (H).
export { wrapUntrusted, isEgressAllowed } from "./safety/sanitize";
