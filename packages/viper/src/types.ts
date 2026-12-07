/**
 * Core data model for the Kairos Viper Bot.
 *
 * These types are the contract between the architecture's components (§3 of the
 * build plan). They intentionally mirror the "Data model" sketch in §7 so that
 * findings, model registry entries, and benchmark cases are portable across the
 * gateway, sandbox, knowledge base, and reporting layers.
 */

import type { ModelBuildMap } from "./util/merge";

export type { ModelBuildMap };

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

export type Severity = "critical" | "high" | "medium" | "low" | "informational";

export type FindingStatus =
  | "open"
  | "resolved"
  | "accepted"
  | "false-positive"
  | "duplicate";

/**
 * DeFi attack classes parameterized to KairosSwap. Kept as a closed union so the
 * playbook, benchmark, and reporting layers all speak the same taxonomy.
 */
export type AttackClass =
  | "oracle-manipulation"
  | "twar-manipulation"
  | "flash-loan"
  | "first-depositor"
  | "donation"
  | "rounding"
  | "liquidation-gaming"
  | "reentrancy"
  | "cross-market"
  | "cross-tenor"
  | "access-control"
  | "share-price-inflation"
  | "settlement-griefing"
  | "vest-cap-bypass"
  | "other";

/** Runtime list mirroring AttackClass — used to compute under-explored classes for
 *  cross-run hypothesis diversification (ledger). Keep in sync with the type. */
export const ATTACK_CLASSES: readonly AttackClass[] = [
  "oracle-manipulation",
  "twar-manipulation",
  "flash-loan",
  "first-depositor",
  "donation",
  "rounding",
  "liquidation-gaming",
  "reentrancy",
  "cross-market",
  "cross-tenor",
  "access-control",
  "share-price-inflation",
  "settlement-griefing",
  "vest-cap-bypass",
];

/** A pinned on-chain target the agent reviews. */
export interface Target {
  /** Human label, e.g. "SwapCore @ base-mainnet". */
  label: string;
  /** Chain id the fork is pinned to. */
  chainId: number;
  /** Block number to fork at (`"latest"` resolves at fork time). */
  block: number | "latest";
  /** Contracts in scope. Own contracts only — never third-party (non-goal §1). */
  contracts: TargetContract[];
  /** Optional subset of market ids to focus on. */
  marketIds?: string[];
}

export interface TargetContract {
  name: string;
  /** Deployed address, or a repo-relative source path for a not-yet-deployed contract. */
  addressOrPath: string;
  /** If this is a proxy, the resolved implementation (filled by resolve_and_read_code). */
  implementation?: string;
}

// ---------------------------------------------------------------------------
// §7 — Finding
// ---------------------------------------------------------------------------

export interface Finding {
  id: string;
  target: string;
  block: number | "latest";
  class: AttackClass;
  severity: Severity;
  status: FindingStatus;
  title: string;
  /** One-paragraph description of the vulnerability and its impact. */
  description: string;
  /** The Foundry test that proves it. Empty until a PoC validates. */
  poc: string;
  /**
   * Net value extracted by the PoC, in the smallest unit of the priced asset,
   * as a decimal string (bigint-safe). Null when the finding is invariant-based
   * rather than value-extraction-based.
   */
  profitDelta: string | null;
  /** True when profitDelta was computed with honest-reference + bounded-capital pricing (§2.3). */
  honestPriced: boolean;
  /** Invariant that was broken, if this is an invariant finding rather than a profit finding. */
  brokenInvariant?: string;
  /** Registry names of every model that independently reproduced this finding.
   *  These are STABLE aliases (`claude-code-opus`) — the UI filter and dedup key. */
  modelsFoundBy: string[];
  /**
   * Registry alias → the full model BUILDS that reproduced this finding under it,
   * e.g. `{ "claude-code-opus": ["claude-opus-5[1m]"] }`, unioned across runs like
   * `modelsFoundBy`. Registry ids are version-agnostic aliases, so without this a
   * finding caught by Opus 4.8 is indistinguishable from one caught by Opus 5.
   * Absent on findings from before build capture, and on providers that report no
   * build (mock) — render `modelsFoundBy` alone then rather than inventing a build.
   */
  modelBuilds?: ModelBuildMap;
  /** ISO timestamp the finding was first validated. */
  firstFound: string;
  /** Commit that fixes it, once triaged and resolved. */
  fixCommit?: string;
  /** Suggested remediation, model-authored, human-reviewed. */
  suggestedFix?: string;
}

// ---------------------------------------------------------------------------
// §7 — ModelRegistryEntry
// ---------------------------------------------------------------------------

export type ModelStatus = "candidate" | "promoted" | "deprecated";

export interface ModelScores {
  /** Fraction of benchmark expected-findings detected [0,1]. */
  detection: number;
  /** False-positive rate: validated-but-not-expected / total reported [0,1]. */
  fp: number;
  /** Mean refinement iterations to a passing PoC. */
  iters: number;
  /** Mean USD cost per benchmark case. */
  cost: number;
}

export interface ModelRegistryEntry {
  /** Unique registry key, e.g. "claude-fable-5". */
  name: string;
  provider: string;
  /** Provider-specific model id passed on the wire. */
  modelId: string;
  contextWindow: number;
  /** USD per 1k output tokens (input priced separately in cost accounting). */
  costPer1kOut: number;
  costPer1kIn: number;
  status: ModelStatus;
  /** Latest benchmark scores; undefined until first benchmarked. */
  scores?: ModelScores;
  /** ISO timestamp of promotion to production reviewer. */
  promotedAt?: string;
  /** Finding ids this model was the FIRST to catch (capability provenance, §5.5). */
  findingsFirstCaught: string[];
}

// ---------------------------------------------------------------------------
// §7 — BenchmarkCase
// ---------------------------------------------------------------------------

export type BenchmarkSource = "historical" | "seeded" | "external";

export interface BenchmarkCase {
  id: string;
  source: BenchmarkSource;
  target: Target;
  /** Expected finding ids (or synthetic labels for seeded/external cases). */
  expectedFindings: string[];
  /** Known-good PoC, when one exists (historical cases). */
  knownPoc?: string;
  /** Invariant predicate id the case is expected to break, for invariant cases. */
  invariant?: string;
  /** Expected attack class — a matchable signal for cases without an invariant,
   *  so detection/FP scoring never credits an unrelated finding. */
  expectedClass?: AttackClass;
  /** Free-text description of what the case exercises. */
  notes: string;
}

// ---------------------------------------------------------------------------
// §7 — KnowledgeEntry
// ---------------------------------------------------------------------------

export type KnowledgeType =
  | "spec"
  | "threat"
  | "invariant"
  | "playbook"
  | "audit";

export interface KnowledgeEntry {
  id: string;
  type: KnowledgeType;
  title: string;
  content: string;
  /** Monotonic version so methodology changes are diffable (principle §2.4). */
  version: number;
  /** Related attack classes, for retrieval. */
  classes?: AttackClass[];
}

// ---------------------------------------------------------------------------
// Invariant catalog — each invariant is intent + a testable predicate (§3C)
// ---------------------------------------------------------------------------

export interface InvariantSpec {
  id: string;
  title: string;
  /** Natural-language intent — what must always hold and why. */
  intent: string;
  /**
   * Solidity expression the sandbox can assert inside a Foundry test. Written
   * against ISwapCore / IERC20 handles named `core` and `token`. This is the
   * "testable predicate" the sandbox evaluates in check_invariant.
   */
  predicate: string;
  severityIfBroken: Severity;
  classes: AttackClass[];
  /** Contracts whose code this invariant constrains. */
  contracts: string[];
}

// ---------------------------------------------------------------------------
// Attack playbook — attack classes parameterized to KairosSwap (§3C)
// ---------------------------------------------------------------------------

export interface PlaybookEntry {
  class: AttackClass;
  title: string;
  /** Generic mechanism of the attack class. */
  mechanism: string;
  /** How it maps onto KairosSwap's specific surface. */
  kairosSurface: string;
  /** Concrete hypotheses the agent should try, phrased as attacker goals. */
  hypotheses: string[];
  /** Invariant ids this class most often breaks. */
  relatedInvariants: string[];
  /** Whether this is a cross-contract / economic class — route the strongest model here (ReX, §4). */
  crossContract: boolean;
}

// ---------------------------------------------------------------------------
// Agentic loop — intermediate structures (§4)
// ---------------------------------------------------------------------------

/** A candidate attack the agent chose to pursue. */
export interface Hypothesis {
  id: string;
  class: AttackClass;
  title: string;
  /** Attacker's goal in one sentence. */
  goal: string;
  /** The model's reasoning for why this might work on this target. */
  rationale: string;
  /** Ids of analogous prior findings the agent cited (Solodit / internal history). */
  citedFindings: string[];
  /** Which invariant a success would break, if any. */
  targetInvariant?: string;
}

/** Result of compiling and running a PoC in the sandbox (ground truth). */
export interface PocResult {
  compiled: boolean;
  ran: boolean;
  passed: boolean;
  /** Net value delta extracted, decimal string; null if not a profit PoC. */
  profitDelta: string | null;
  /** Whether profitDelta reflects honest-reference + bounded-capital pricing. */
  honestPriced: boolean;
  /** Raw VIPER_INVARIANT_BROKEN marker from the run (independent of profit/passed). */
  invariantBroken: boolean;
  /** True when the outcome was measured by the sandbox-owned ViperBase contract
   *  (real balances) rather than self-reported by the PoC — a strictly stronger
   *  ground-truth signal (§P1.1). */
  sandboxMeasured?: boolean;
  /**
   * `checked` is true only when the PoC actually compiled and ran, so `held` is
   * meaningful. When `checked` is false the invariant was NOT verified — callers
   * must not treat `held` as "the invariant holds".
   */
  invariantResult?: { predicateId: string; checked: boolean; held: boolean; witness?: string };
  gasUsed?: number;
  /** Compiler / runner diagnostics (stderr, revert reasons, trace tail). */
  diagnostics: string;
  /** True when the sandbox ran without a real Foundry toolchain (labelled, not ground truth). */
  simulated: boolean;
}

/**
 * Header metadata RE-DERIVED from the final validated PoC (§triage / reconcile).
 * The refine loop can mutate a PoC into a DIFFERENT mechanism than the hypothesis
 * that seeded it; when it does, the hypothesis-derived title/class/invariant/
 * description go stale and describe a theory the PoC itself refuted. This carries
 * what the PoC actually proves — the authoritative header. Undefined when the
 * reconcile pass didn't run (finding not validated) or its output couldn't be
 * parsed (fail-soft: callers fall back to the `hypothesis` fields).
 */
export interface ReconciledMeta {
  title: string;
  class: AttackClass;
  /** One-paragraph description of the mechanism the PoC actually proves. */
  description: string;
  /** EFFECTIVE invariant for the finding: a catalog-verified id from the
   *  reconcile output; the hypothesis's invariant when the output carried no
   *  trustworthy signal (key omitted or a hallucinated id); undefined only when
   *  the model EXPLICITLY cleared it (null) AND the sandbox measured no invariant
   *  break — the pure value-extraction case. A model-issued clear can never erase
   *  an invariant the run actually broke. */
  brokenInvariant?: string;
  suggestedFix?: string;
  /** True when the re-derived class or broken invariant differs from the
   *  hypothesis — i.e. the PoC drifted and the header was regenerated, not merely
   *  re-confirmed. Recorded for provenance/telemetry. */
  driftedFromHypothesis: boolean;
}

/** A hypothesis carried through the loop with its synthesized PoC and verdict. */
export interface CandidateFinding {
  hypothesis: Hypothesis;
  poc: string;
  result: PocResult;
  iterations: number;
  /** Set once the economic-realism gate accepts it. */
  validated: boolean;
  /** Header re-derived from the validated PoC (§triage). Set only after a validated
   *  finding is reconciled; undefined otherwise, and callers fall back to the
   *  `hypothesis` fields so behaviour never regresses when reconciliation is off. */
  reconciled?: ReconciledMeta;
}

// ---------------------------------------------------------------------------
// Orchestrator — review job spec (§3A)
// ---------------------------------------------------------------------------

export type TriggerKind =
  | "cron-weekly"
  | "deploy"
  | "param-change"
  | "dependency-bump"
  | "new-model"
  | "manual";

export interface ReviewJob {
  id: string;
  trigger: TriggerKind;
  target: Target;
  /** Registry names of the models to run (single or ensemble). */
  modelSet: string[];
  /** Hard USD cap for the whole job (§9, §2.9). */
  budgetUsd: number;
  /** Max refinement iterations per hypothesis (A1: most successes within ~5). */
  maxIterations: number;
  /** Max hypotheses to pursue this run. */
  maxHypotheses: number;
  /** Ceiling on promoted *medium/low* pocable ToB leads pursued beyond maxHypotheses. */
  maxTobLeads: number;
  /** SAFETY cap on promoted *high/critical* ToB leads. Set high enough to never bind
   *  for a realistic report (so every genuine high/critical is investigated), but it
   *  bounds a degenerate/compromised ToB response that emits thousands of items —
   *  ToB output is untrusted and drives an expensive PoC loop (unmetered CLI providers
   *  have no budget stop). Truncation is logged, never silent. 0 disables promotion
   *  entirely (benchmark). */
  maxHiCritLeads: number;
  /** Run Slither and feed its output to recon as context (default true). */
  staticAnalysis?: boolean;
  /** Run a deep property-fuzz campaign and seed hypotheses from failures (default false — slow). */
  deepFuzz?: boolean;
  /** Max model calls in flight at once, GLOBAL across all models and hypotheses. The
   *  review runs models and hypotheses concurrently; this bounds how many heavy CLI
   *  subprocesses spawn at a time. forge runs are serialized separately (cache safety). */
  concurrency: number;
  createdAt: string;
}

export interface ReviewResult {
  jobId: string;
  target: string;
  modelSet: string[];
  candidates: CandidateFinding[];
  /** Only validated, economically-plausible, de-duplicated findings. */
  validatedFindings: Finding[];
  /** New or changed since the last run for this target (what actually gets reported). */
  newOrChanged: Finding[];
  /** Static-analysis signals fed to recon this run (context, not findings). */
  staticSignals?: StaticFinding[];
  /** Trail of Bits pass coverage this run — so a failed pass isn't read as clean. */
  tobStatus?: { attempted: number; succeeded: number };
  /** What each registry alias in `modelSet` actually resolved to this run. */
  modelBuilds?: ModelBuildMap;
  usdSpent: number;
  startedAt: string;
  finishedAt: string;
}

// ---------------------------------------------------------------------------
// Trail of Bits companion report — qualitative narrative + structured leads (§P0)
// ---------------------------------------------------------------------------

/**
 * A single finding the ToB methodology pass surfaced. These are LEADS: `pocable`
 * ones should still be proven by a Foundry PoC in the validate loop (and get a
 * "PoC-validated" badge if one held); non-`pocable` ones (governance,
 * centralization, upgradeability, spec/docs) can't reduce to a PoC and are routed
 * to human review. `class`/`severity` are free-form (the model's own ToB-scale
 * labels), not the execution-side `AttackClass`/`Severity` enums.
 */
export interface TobFinding {
  title: string;
  class: string;
  severity: string;
  /** Model's judgement: can a Foundry PoC prove this (economic/execution) or is it qualitative? */
  pocable: boolean;
  /** 1–2 sentence exploit scenario / mechanism — enough for the validate loop to
   *  synthesize a PoC when this lead is promoted to a hypothesis. */
  detail?: string;
}

/** Persisted ToB companion report: the narrative + its structured findings. */
export interface TobReport {
  /** Registry name, e.g. `claude-code-opus`. */
  model: string;
  /** The build that alias resolved to for this report, e.g. `claude-opus-5[1m]`. */
  modelBuild?: string;
  target: string;
  at: string;
  markdown: string;
  findings: TobFinding[];
}

// ---------------------------------------------------------------------------
// Static analysis (Slither/Aderyn) — cheap CONTEXT signals, never the deliverable (§1)
// ---------------------------------------------------------------------------

export type ToolImpact = "high" | "medium" | "low" | "informational" | "optimization";
export type ToolConfidence = "high" | "medium" | "low";

export interface StaticFinding {
  /** Detector/check id, e.g. "reentrancy-eth", "divide-before-multiply". */
  check: string;
  impact: ToolImpact;
  confidence: ToolConfidence;
  description: string;
  /** Source locations the detector flagged. */
  locations: { file: string; lines: number[] }[];
  /** Which tool produced it. */
  tool: "slither" | "aderyn";
}

// ---------------------------------------------------------------------------
// Property fuzzing (Foundry invariants / Echidna / Medusa) — a validation arm (§3E)
// ---------------------------------------------------------------------------

export type FuzzTool = "foundry-invariant" | "echidna" | "medusa";

export interface FuzzFailure {
  /** The property / invariant that broke. */
  property: string;
  /** The minimized call sequence that broke it, if the tool reported one. */
  callSequence?: string[];
  /** Counterexample / shrink detail for the report. */
  detail: string;
}

export interface FuzzResult {
  tool: FuzzTool;
  /** Whether the underlying binary was present and actually ran. */
  available: boolean;
  ran: boolean;
  /** Number of properties/invariants exercised. */
  propertiesTested: number;
  /** Broken properties (empty = all held over the campaign). */
  failures: FuzzFailure[];
  /** Runner budget actually used, for report/telemetry. */
  runs?: number;
  diagnostics: string;
}

/** Which security tools were present for a run — recorded in the audit report's coverage appendix. */
export interface ToolCoverage {
  forge: boolean;
  slither: boolean;
  echidna: boolean;
  medusa: boolean;
  halmos: boolean;
}
