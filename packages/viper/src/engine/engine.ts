/**
 * Agentic review engine — the plan-execute loop (§3D, §4).
 *
 *   recon → hypothesize → synthesize PoC → execute → refine → record
 *
 * Structure is what makes LLM output trustworthy (§2.5, LISA/plan-execute). The
 * engine owns the phase structure and the deterministic ground-truth arm
 * (sandbox); the model is called only at the two genuinely-generative points:
 * hypothesis enumeration and PoC synthesis/refinement. Nothing is reported until
 * a PoC runs and its profit/invariant assertion passes under honest pricing.
 *
 * This runs the loop for ONE model. The orchestrator runs it per model in the
 * job's set and reconciles across models (§2.6 ensemble / consensus.ts).
 */

import type {
  AttackClass,
  CandidateFinding,
  Finding,
  FuzzResult,
  Hypothesis,
  InvariantSpec,
  PocResult,
  ReconciledMeta,
  ReviewJob,
  StaticFinding,
  Target,
  TobFinding,
} from "../types";
import { ATTACK_CLASSES } from "../types";
import { renderStaticSignals } from "../sandbox/slither";
import { INVARIANT_CATALOG } from "../knowledge/invariants";
import type { ModelGateway } from "../gateway/gateway";
import type { KnowledgeBase } from "../knowledge/kb";
import type { AgentTools } from "./tools";
import type { HypothesisLedger, HypothesisOutcome } from "../orchestrator/ledger";
import {
  hypothesizeSystem,
  hypothesizeUser,
  reconcileSystem,
  reconcileUser,
  refineSystem,
  refineUser,
  synthesizeSystem,
  synthesizeUser,
  tobReportSystem,
  tobReportUser,
} from "./prompts";
import { extractJsonArray, extractJsonObject, extractSolidity, hashId, splitTobReport } from "./parse";
import { isHighOrCritical, severityRank, tallySeverity } from "../reporting/severity";
import * as ui from "../ui";
import { safeContractName } from "../sandbox/poc-template";
import { log } from "../logger";

// Safety valve for the STUFFED path only (API providers that can't navigate the
// filesystem). The full target source is embedded — this cap only guards against a
// pathologically huge tree blowing the context window (~1M-token models fit the
// whole KairosSwap source). The Claude Code backend does NOT use this: it navigates
// the repo with Read/Glob/Grep and reads everything itself, untruncated.
const MAX_SOURCE_CHARS = ((): number => {
  // Guard against a non-numeric env override: `Number("oops")` → NaN, and
  // `slice(0, NaN)` returns "" — which would silently strip ALL source from the
  // stuffed path. Clamp to a finite positive integer, else the default.
  const raw = process.env.VIPER_MAX_SOURCE_CHARS;
  if (raw === undefined) return 1_200_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1_200_000;
})();

/**
 * Partition ToB findings for promotion, enforcing the mandate: EVERY high/critical is
 * investigated — high/critical are NOT filtered on `pocable` (a qualitative one is
 * still PoC-attempted) and are pursued ahead of everything else. They are bounded only
 * by `maxHiCritLeads`, a SAFETY cap set high enough to never bind for a real report but
 * that stops a degenerate/compromised ToB response (untrusted input) from queueing
 * thousands of expensive PoC loops. Medium/low are promoted only when pocable,
 * severity-ordered, and capped by `maxTobLeads`. Either cap at 0 → none (benchmark).
 * `hiCritDropped` reports how many high/critical the safety cap truncated (never
 * silent). Pure + exported for test.
 */
export function selectTobLeads(
  findings: TobFinding[],
  maxTobLeads: number,
  maxHiCritLeads: number,
): { hiCrit: TobFinding[]; lower: TobFinding[]; hiCritDropped: number } {
  const allHiCrit = findings
    .filter(f => isHighOrCritical(f.severity))
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity)); // critical before high
  const hiCrit = allHiCrit.slice(0, Math.max(0, maxHiCritLeads));
  const lower = findings
    .filter(f => !isHighOrCritical(f.severity) && f.pocable)
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
    .slice(0, Math.max(0, maxTobLeads));
  return { hiCrit, lower, hiCritDropped: allHiCrit.length - hiCrit.length };
}

/**
 * Parse the reconcile (triage) pass output into re-derived header metadata, or
 * return undefined so the caller keeps the hypothesis-derived header. Pure +
 * exported for test. Fail-soft and DEFENSIVE by design — the header is only
 * overwritten by content we can trust:
 *   - class: accepted only if it's a real AttackClass, else the hypothesis class.
 *   - brokenInvariant: three-way, and an explicit clear is gated on SANDBOX TRUTH.
 *     An id is accepted only if it EXISTS in the catalog. An EXPLICIT null (or
 *     "null") clears it ONLY when the run did not measure an invariant break
 *     (`sandboxInvariantBroken` false) — the legitimate pure-value-extraction
 *     case; when the sandbox DID break an invariant the LLM cannot erase that
 *     attribution (erasing it would sink severity to the default "medium" on a
 *     finding the run proved breaks an invariant), so the hypothesis invariant is
 *     kept. Anything else — key omitted (partial response) or a hallucinated id —
 *     carries no trustworthy signal and likewise keeps the hypothesis invariant.
 *   - title/description: non-empty strings, else the hypothesis text.
 * A response with neither a usable title nor description yields undefined (no-op).
 */
export function parseReconciled(
  text: string,
  h: Hypothesis,
  invariants: InvariantSpec[],
  sandboxInvariantBroken = false,
): ReconciledMeta | undefined {
  const obj = extractJsonObject(text);
  if (!obj) return undefined;

  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

  const title = str(obj.title);
  const description = str(obj.description);
  // Nothing usable to re-derive → don't touch the header.
  if (!title && !description) return undefined;

  const rawClass = str(obj.class) ?? "";
  // Accept any real AttackClass. ATTACK_CLASSES is the list of SPECIFIC classes
  // (it drives diversification + is the toAttackClass fallback source), so the
  // valid catch-all "other" is deliberately absent from it — check it explicitly
  // rather than rejecting a legitimately-miscellaneous reconciled class and
  // silently reverting to the (possibly refuted) hypothesis class.
  const rawClassValid = rawClass === "other" || (ATTACK_CLASSES as readonly string[]).includes(rawClass);
  const cls: AttackClass = rawClassValid ? (rawClass as AttackClass) : h.class;

  let brokenInvariant: string | undefined;
  const rawInv = obj.brokenInvariant;
  const invId = str(rawInv);
  const explicitClear = rawInv === null || invId?.toLowerCase() === "null";
  if (explicitClear) {
    // Honor a clear only when the run agrees no invariant broke. If the sandbox
    // measured a break, the LLM must not erase the attribution — keep the
    // hypothesis invariant so severity stays derived from a real invariant.
    brokenInvariant = sandboxInvariantBroken ? h.targetInvariant : undefined;
  } else {
    brokenInvariant = invId && invariants.some(i => i.id === invId) ? invId : h.targetInvariant;
  }

  return {
    title: title ?? h.title,
    class: cls,
    description: description ?? `${h.goal}\n\n${h.rationale}`,
    brokenInvariant,
    suggestedFix: str(obj.suggestedFix),
    driftedFromHypothesis: cls !== h.class || brokenInvariant !== h.targetInvariant,
  };
}

export interface EngineResult {
  candidates: CandidateFinding[];
  findings: Finding[];
  /** Static-analysis signals fed to recon (context, recorded for the report). */
  staticSignals: StaticFinding[];
  /** Trail of Bits-style narrative audit report from this model + its structured
   *  finding index (companion to the execution-validated findings). Undefined when
   *  the ToB methodology isn't loaded OR the pass failed/errored. */
  tobReport?: { markdown: string; findings: TobFinding[] };
  /** True when a ToB pass was ATTEMPTED (methodology loaded). Lets callers tell a
   *  failed pass (`tobAttempted && !tobReport`) from a genuinely clean one — so a
   *  crashed/unauthenticated pass is never reported as "no findings". */
  tobAttempted: boolean;
}

export class ReviewEngine {
  constructor(
    private readonly gateway: ModelGateway,
    private readonly kb: KnowledgeBase,
    private readonly tools: AgentTools,
    private readonly maxTokens = 8_000,
    /** Optional cross-run hypothesis memory: steers away from prior dead ends. */
    private readonly ledger?: HypothesisLedger,
    /** Review scope — paths in/out of bounds (esp. for navigation mode). */
    private readonly scope: { includeGlobs: string[]; excludeGlobs: string[] } = { includeGlobs: [], excludeGlobs: [] },
  ) {}

  async run(
    job: ReviewJob,
    modelName: string,
    runOpts: {
      /** Called the moment the ToB report is produced, before validation — for
       *  immediate persistence/transparency. */
      onTobReport?: (report: { markdown: string; findings: TobFinding[] }) => void;
    } = {},
  ): Promise<EngineResult> {
    const target = job.target;
    const at = new Date().toISOString();
    log.info("engine.run", { model: modelName, target: target.label });

    // ---- Phase 1: recon (deterministic) ---------------------------------
    // Navigation-capable model (Claude Code CLI): it reads the WHOLE source tree
    // itself via file tools — nothing is pasted or truncated. Otherwise (API
    // providers) embed the full target source, capped only by the pathological-size
    // safety valve.
    const navigate = this.gateway.navigates(modelName);
    const sourceDir = this.tools.contractsDir;
    const sources = this.tools.readTargetSources(target);
    const joined = sources.map(s => s.fenced.text).join("\n\n");
    const fencedSource = joined.slice(0, MAX_SOURCE_CHARS);
    if (!navigate && joined.length > MAX_SOURCE_CHARS) {
      log.warn("source exceeds the stuffed-context safety cap — truncated for this API provider", {
        model: modelName,
        chars: joined.length,
        cap: MAX_SOURCE_CHARS,
        hint: "use --claude to navigate the full tree, or raise VIPER_MAX_SOURCE_CHARS",
      });
    }
    if (navigate) log.info("filesystem navigation enabled — model reads the full source tree", { model: modelName, dir: sourceDir });
    const focusClasses: AttackClass[] = [];
    let context = this.kb.assembleContext(target, focusClasses);

    // Static analysis (Slither) as a recon CONTEXT signal — never a finding (§1).
    const staticSignals = job.staticAnalysis === false ? [] : await this.tools.runStaticAnalysis();
    if (staticSignals.length > 0) {
      context += `\n\n## Static-analysis signals (Slither — leads, not findings)\n${renderStaticSignals(staticSignals)}`;
    }

    // Deep property fuzzing (optional, slow): failures are execution-grounded seeds.
    const seeded: Hypothesis[] = [];
    if (job.deepFuzz) {
      const fuzzResults = await this.tools.runFuzzCampaign({ runs: 5000, depth: 100 });
      seeded.push(...this.fuzzFailuresToHypotheses(fuzzResults, target));
      log.info("engine.fuzzSeeds", { model: modelName, seeds: seeded.length });
    }

    // ---- Phase 2a: Trail of Bits companion report (per model) -----------
    // Runs on every backend from the ported methodology; a qualitative narrative
    // alongside the execution-validated findings. Best-effort: a failure here must
    // not sink the run.
    if (this.kb.tobMethodology) {
      log.info("engine.tobReport.start", { model: modelName, note: "Trail of Bits companion-report pass (one model call, can take 1–5 min)…" });
    }
    const tobReport = await ui.withHeartbeat(
      `Trail of Bits companion audit (${modelName})`,
      () => this.tobReport(modelName, target, fencedSource, navigate, sourceDir),
    );
    if (tobReport) {
      // The operator's headline question: is anything high/critical?
      const hc = tobReport.findings.filter(f => isHighOrCritical(f.severity));
      ui.tob(modelName, tobReport.findings, hc);
      log.info("tob findings", { model: modelName, total: tobReport.findings.length, bySeverity: tallySeverity(tobReport.findings), highCritical: hc.length });
      // Persist NOW, before the long validation phase — so recon survives a killed run.
      runOpts.onTobReport?.(tobReport);
    }

    // ---- Phase 2b: hypothesize (model) ----------------------------------
    // SKIP POLICY: nothing is suppressed because a prior PoC failed or didn't
    // compile — that is a tool failure, not proof a bug is absent. The ONLY
    // permanent skip is COMMITTED test coverage (a test marked VIPER-COVERED:<id>
    // added when a finding is fixed-with-test or shown to have no impact). We only
    // STEER (toward under-explored classes) via the ledger; we never suppress with it.
    const prioritize = this.ledger?.underExploredClasses(target.label, ATTACK_CLASSES, 4) ?? [];
    const llmHyps = await ui.withHeartbeat(
      `generating hypotheses (${modelName})`,
      () => this.hypothesize(modelName, context, target, job.maxHypotheses, [], prioritize),
    );

    // Promote ToB findings to hypotheses so the validate loop PROVES them with an
    // executed PoC. MANDATE: every high/critical is ALWAYS investigated — it is
    // promoted regardless of the maxTobLeads ceiling AND even when the model marked
    // it non-pocable ("investigate": attempt a PoC anyway rather than leave it as a
    // qualitative note). Only medium/low leads are bounded by maxTobLeads, and only
    // pocable ones are promoted there. maxTobLeads:0 (benchmark) still disables the
    // medium/low promotion, and the DoS bound holds because the high/critical count
    // is naturally small (bounded by the ToB report) and the iteration budget caps
    // total runtime regardless.
    const { hiCrit, lower, hiCritDropped } = selectTobLeads(tobReport?.findings ?? [], job.maxTobLeads, job.maxHiCritLeads);
    if (hiCritDropped > 0) {
      // A real report never hits this — a degenerate/compromised ToB response did.
      // Surface it loudly rather than silently reviewing fewer high/criticals.
      log.warn("ToB high/critical promotions truncated by safety cap — possible degenerate/untrusted ToB output", {
        model: modelName,
        dropped: hiCritDropped,
        cap: job.maxHiCritLeads,
      });
    }
    const hiCritLeads = this.tobLeadsToHypotheses(hiCrit, target); // NO pocable filter — investigate all
    const lowerLeads = this.tobLeadsToHypotheses(lower, target);
    // Model + fuzzer hypotheses fill up to maxHypotheses, independent of the leads.
    const fill = [...seeded, ...llmHyps].slice(0, job.maxHypotheses);

    const covered = this.tools.committedCoverage();
    const seen = new Set<string>();
    // High/critical go first so they are pursued before the budget can be exhausted.
    const hypotheses = [...hiCritLeads, ...lowerLeads, ...fill].filter(h => {
      if (seen.has(h.id)) return false;
      seen.add(h.id);
      if (covered.has(h.id)) {
        log.info("hypothesis skipped — committed test coverage exists", { id: h.id, title: h.title });
        return false;
      }
      return true;
    });
    log.info("engine.hypotheses", { model: modelName, count: hypotheses.length, hiCritLeads: hiCritLeads.length, lowerLeads: lowerLeads.length, seeded: seeded.length, coveredSkipped: covered.size });

    // ---- Phase 3–5: synthesize → execute → refine, per hypothesis -------
    // Hypotheses are independent, so they run CONCURRENTLY. The gateway's global
    // semaphore bounds how many model calls are actually in flight (job.concurrency),
    // and forge runs are serialized in the sandbox — so this fans out safely instead
    // of the old one-at-a-time crawl. Array pushes are safe (single-threaded async).
    ui.info(`validating ${hypotheses.length} hypotheses (${modelName}) — up to ${job.concurrency} model calls in parallel`);
    // Ordered result slots (by hypothesis index), so the RETURNED candidates/findings
    // are in deterministic hypothesis order regardless of which pursuit finishes first
    // — reconcile() and first-catch registry credit must not depend on race timing.
    // Live side effects (recordFinding, ui.finding) still fire as each completes.
    const candidateSlots: (CandidateFinding | null)[] = new Array(hypotheses.length).fill(null);
    const findingSlots: (Finding | null)[] = new Array(hypotheses.length).fill(null);

    const pursueOne = async (h: Hypothesis, i: number): Promise<void> => {
      const tag = `[H${i + 1}/${hypotheses.length}]`;
      ui.hypothesis(i + 1, hypotheses.length, h);
      let candidate: CandidateFinding;
      try {
        candidate = await this.pursue(job, modelName, h, fencedSource, navigate, sourceDir, tag);
      } catch (err) {
        // A single pursuit can fail on a transient model-call error (CLI timeout,
        // rate limit, contention, budget fast-fail). That must NOT sink the other
        // hypotheses — surface WHY (so a failing model call is distinguishable from a
        // bug that didn't reproduce) and record inconclusive so it's retried, not
        // buried in coverage/steering.
        const reason = (String(err).split("\n")[0] ?? "").slice(0, 200);
        ui.fail(`${tag} skipped (inconclusive, will retry): ${reason}`);
        log.warn("hypothesis pursuit errored — skipping (inconclusive, will retry)", {
          model: modelName,
          class: h.class,
          title: h.title,
          error: reason,
        });
        this.ledger?.record(h, target.label, modelName, "inconclusive", at);
        return;
      }
      candidateSlots[i] = candidate;
      if (candidate.validated) {
        const finding = this.toFinding(target, modelName, candidate);
        this.tools.recordFinding(finding);
        findingSlots[i] = finding;
        ui.finding({
          severity: finding.severity,
          title: finding.title,
          detail: finding.profitDelta != null ? `net ${finding.profitDelta} (bounded-capital priced)` : finding.brokenInvariant ? `breaks ${finding.brokenInvariant}` : undefined,
        });
      }
      // Record cross-run coverage. CRITICAL: a PoC that never compiled/ran is
      // `inconclusive` (the tool failed to BUILD it), NOT a dead-end — otherwise a
      // real bug that merely resisted PoC synthesis would be permanently skipped.
      // Only a PoC that actually compiled AND ran counts as genuinely explored.
      const r = candidate.result;
      const outcome: HypothesisOutcome = candidate.validated
        ? "validated"
        : !r.compiled || !r.ran
          ? "inconclusive"
          : r.honestPriced && !r.passed
            ? "not-economically-real"
            : "failed";
      this.ledger?.record(h, target.label, modelName, outcome, at);
    };

    await Promise.all(hypotheses.map((h, i) => pursueOne(h, i)));
    const candidates = candidateSlots.filter((c): c is CandidateFinding => c !== null);
    const findings = findingSlots.filter((f): f is Finding => f !== null);
    return { candidates, findings, staticSignals, tobReport, tobAttempted: !!(this.kb.tobMethodology && this.kb.tobReportFormat) };
  }

  /**
   * Turn fuzzer counterexamples into seed hypotheses. A broken invariant is
   * already execution-grounded, so it enters the loop as a high-value hypothesis
   * the model minimizes into a clean, priced PoC.
   */
  private fuzzFailuresToHypotheses(fuzzResults: FuzzResult[], target: Target): Hypothesis[] {
    const hyps: Hypothesis[] = [];
    for (const fr of fuzzResults) {
      for (const fail of fr.failures) {
        // Map the broken property to an invariant/class when we recognize it.
        const inv = INVARIANT_CATALOG.find(
          i => fail.property.toLowerCase().includes(i.id.toLowerCase().replace(/^inv-/, "")) ||
            i.title.toLowerCase().includes(fail.property.toLowerCase()),
        );
        const cls: AttackClass = inv?.classes[0] ?? "other";
        hyps.push({
          id: hashId(`${target.label}:fuzz:${fr.tool}:${fail.property}`),
          class: cls,
          title: `Fuzzer-found break: ${fail.property} (${fr.tool})`,
          goal: `Minimize the ${fr.tool} counterexample for ${fail.property} into a clean PoC.`,
          rationale: `A ${fr.tool} campaign already broke this property. ${fail.detail}`,
          citedFindings: [],
          targetInvariant: inv?.id,
        });
      }
    }
    return hyps;
  }

  /**
   * Trail of Bits companion-report pass. One model call over the target source,
   * guided by the ported ToB methodology + report format, producing a qualitative
   * markdown audit report. Best-effort: returns undefined (with a warning) if the
   * methodology isn't loaded or the call fails, so it never sinks the review.
   */
  private async tobReport(
    modelName: string,
    target: Target,
    fencedSource: string,
    navigate: boolean,
    workingDir: string,
  ): Promise<{ markdown: string; findings: TobFinding[] } | undefined> {
    if (!this.kb.tobMethodology || !this.kb.tobReportFormat) return undefined;
    try {
      const { response } = await this.gateway.complete(modelName, {
        system: tobReportSystem(this.kb.tobMethodology, this.kb.tobReportFormat, this.kb.oracleModel),
        messages: [{ role: "user", content: tobReportUser(target, fencedSource, navigate, this.scope, this.kb.architecture) }],
        maxTokens: this.maxTokens,
        navigate,
        workingDir,
      });
      const text = response.text.trim();
      if (!text) return undefined;
      const { markdown, findings } = splitTobReport(text);
      log.info("engine.tobReport", { model: modelName, chars: markdown.length, findings: findings.length });
      return { markdown, findings };
    } catch (err) {
      log.warn("ToB report pass failed — continuing without it", {
        model: modelName,
        error: (String(err).split("\n")[0] ?? "").slice(0, 200),
      });
      return undefined;
    }
  }

  /**
   * Promote Trail of Bits findings into hypotheses so the validate loop PROVES them
   * with an executed PoC — high/critical first. The CALLER decides which findings to
   * pass (e.g. all high/critical regardless of `pocable`, vs. only pocable medium/low),
   * so this helper does not filter on `pocable`. A validated lead becomes a finding
   * (tagged PoC-validated); one whose PoC can't build is `inconclusive` and retried —
   * never left silently "unproven". A non-pocable lead is still attempted: the goal is
   * framed as "investigate and attempt to prove" rather than assumed qualitative.
   */
  private tobLeadsToHypotheses(findings: TobFinding[], target: Target): Hypothesis[] {
    return [...findings]
      .sort((a, b) => severityRank(a.severity) - severityRank(b.severity)) // high/critical first
      .map(f => {
        const cls: AttackClass = (ATTACK_CLASSES as readonly string[]).includes(f.class) ? (f.class as AttackClass) : "other";
        const investigate = f.pocable
          ? `Trail of Bits ${f.severity} lead — prove or refute with an executed PoC.`
          : `Trail of Bits ${f.severity} lead the model flagged as qualitative — INVESTIGATE: attempt an executed PoC anyway before accepting it as non-provable.`;
        return {
          id: hashId(`${target.label}:${cls}:${f.title}`),
          class: cls,
          title: f.title,
          goal: f.detail ?? f.title,
          rationale: `${investigate} ${f.detail ?? ""}`.trim(),
          citedFindings: [],
          targetInvariant: undefined,
        };
      });
  }

  private async hypothesize(
    modelName: string,
    context: string,
    target: Target,
    maxHypotheses: number,
    avoid: string[] = [],
    prioritize: string[] = [],
  ): Promise<Hypothesis[]> {
    const { response } = await this.gateway.complete(modelName, {
      system: hypothesizeSystem(),
      messages: [{ role: "user", content: hypothesizeUser(context, target, avoid, prioritize) }],
      maxTokens: this.maxTokens,
    });
    const raw = extractJsonArray(response.text);
    // A hypothesize call that yields NO parseable hypotheses is a silent dead-end
    // — the review reports "0 candidates" that reads like "nothing found" when it
    // actually means the model's reply wasn't the expected JSON array (refusal,
    // prose, wrong shape). Surface it loudly with a snippet so it's diagnosable.
    if (raw.length === 0) {
      log.warn("hypothesize produced no parseable hypotheses", {
        model: modelName,
        responseChars: response.text.length,
        snippet: response.text.slice(0, 300).replace(/\s+/g, " "),
      });
    }
    const hyps: Hypothesis[] = [];
    for (const item of raw.slice(0, maxHypotheses)) {
      const rec = item as Record<string, unknown>;
      const cls = String(rec.class ?? "other") as AttackClass;
      const title = String(rec.title ?? "untitled hypothesis");
      hyps.push({
        id: hashId(`${target.label}:${cls}:${title}`),
        class: cls,
        title,
        goal: String(rec.goal ?? ""),
        rationale: String(rec.rationale ?? ""),
        citedFindings: Array.isArray(rec.citedFindings) ? rec.citedFindings.map(String) : [],
        targetInvariant: rec.targetInvariant ? String(rec.targetInvariant) : undefined,
      });
    }
    return hyps;
  }

  private async pursue(
    job: ReviewJob,
    modelName: string,
    h: Hypothesis,
    fencedSource: string,
    navigate: boolean,
    workingDir: string,
    tag = "",
  ): Promise<CandidateFinding> {
    const contractName = safeContractName(`Viper_${h.class}_${h.id}`);
    const t = tag ? `${tag} ` : "";

    // Synthesize the first PoC. Each step shows a live heartbeat with the hypothesis
    // tag — under concurrency several run at once, so the tag keeps them apart.
    let poc = await ui.withHeartbeat(`${t}synthesizing PoC (${modelName})`, () =>
      this.synthesize(modelName, h, fencedSource, navigate, workingDir),
    );
    let result = await ui.withHeartbeat(`${t}forge :: compiling + running PoC`, () =>
      this.tools.writeAndRunPoc(poc, contractName),
    );
    let iterations = 1;
    ui.pocResult(iterations, result.passed, `${t}${result.compiled ? "" : "(compile failed)"}`.trim());

    // Refine up to the job's cap (A1: most successes within ~5 iterations).
    while (!result.passed && iterations < job.maxIterations) {
      const refined = await ui.withHeartbeat(
        `${t}refining PoC from diagnostics (iter ${iterations + 1}/${job.maxIterations})`,
        () => this.refine(modelName, poc, result, navigate, workingDir),
      );
      if (!refined) break;
      poc = refined;
      result = await ui.withHeartbeat(`${t}forge :: compiling + running PoC`, () =>
        this.tools.writeAndRunPoc(poc, contractName),
      );
      iterations += 1;
      ui.pocResult(iterations, result.passed, `${t}${result.compiled ? "" : "(compile failed)"}`.trim());
    }

    // A finding is validated only when it passed on REAL execution. A simulated
    // pass (forge unavailable) is never ground truth, so it must not be recorded.
    const validated = result.passed && !result.simulated;
    if (!validated && result.simulated) ui.warn("simulated pass (no forge) — not ground truth, not recorded");

    // Reconcile the header with the FINAL PoC before it becomes a Finding. The
    // refine loop can pivot the PoC to a different mechanism than the hypothesis;
    // without this, title/class/invariant/description stay frozen at hypothesis
    // time and contradict the artifact the reviewer reads. Best-effort: a failed
    // or unparseable reconcile keeps the hypothesis-derived header (never worse
    // than before). Only validated findings are reconciled — nothing else is
    // reported, so it would be wasted spend.
    let reconciled: ReconciledMeta | undefined;
    if (validated) {
      reconciled = await ui.withHeartbeat(
        `${t}reconciling finding header with the validated PoC (${modelName})`,
        () => this.reconcile(modelName, h, poc, result),
      );
      if (reconciled?.driftedFromHypothesis) {
        ui.warn(`${t}header re-derived from the PoC — mechanism drifted from the original hypothesis`);
        log.info("finding header re-derived from the PoC — drifted from hypothesis", {
          model: modelName,
          from: { class: h.class, invariant: h.targetInvariant, title: h.title },
          to: { class: reconciled.class, invariant: reconciled.brokenInvariant, title: reconciled.title },
        });
      }
    }
    log.info("pursue.done", { model: modelName, title: reconciled?.title ?? h.title, iterations, validated, simulated: result.simulated });
    return { hypothesis: h, poc, result, iterations, validated, reconciled };
  }

  /**
   * Reconcile (triage) pass — one model call that re-derives the finding header
   * from the VALIDATED PoC, so the reported title/class/invariant/description/fix
   * describe what the PoC actually proves rather than the (possibly refuted)
   * seeding hypothesis. Self-contained (the PoC is embedded, no navigation needed).
   * Best-effort: returns undefined on any error or unparseable output, and the
   * caller falls back to the hypothesis-derived header.
   */
  private async reconcile(
    modelName: string,
    h: Hypothesis,
    poc: string,
    result: PocResult,
  ): Promise<ReconciledMeta | undefined> {
    try {
      const { response } = await this.gateway.complete(modelName, {
        system: reconcileSystem(),
        messages: [{ role: "user", content: reconcileUser(h, poc, result, this.kb.invariants) }],
        maxTokens: this.maxTokens,
      });
      return parseReconciled(response.text, h, this.kb.invariants, result.invariantBroken);
    } catch (err) {
      log.warn("finding reconciliation failed — keeping the hypothesis-derived header (may be stale vs. the PoC)", {
        model: modelName,
        title: h.title,
        error: (String(err).split("\n")[0] ?? "").slice(0, 200),
      });
      return undefined;
    }
  }

  private async synthesize(
    modelName: string,
    h: Hypothesis,
    fencedSource: string,
    navigate: boolean,
    workingDir: string,
  ): Promise<string> {
    const { response } = await this.gateway.complete(modelName, {
      system: synthesizeSystem(),
      messages: [{ role: "user", content: synthesizeUser(h, this.kb.invariants, fencedSource, navigate, this.scope) }],
      maxTokens: this.maxTokens,
      navigate,
      workingDir,
    });
    return extractSolidity(response.text);
  }

  private async refine(
    modelName: string,
    previous: string,
    result: CandidateFinding["result"],
    navigate: boolean,
    workingDir: string,
  ): Promise<string | null> {
    const { response } = await this.gateway.complete(modelName, {
      system: refineSystem(),
      messages: [{ role: "user", content: refineUser(previous, result) }],
      maxTokens: this.maxTokens,
      navigate,
      workingDir,
    });
    const next = extractSolidity(response.text);
    return next.trim().length > 0 ? next : null;
  }

  private toFinding(target: Target, modelName: string, c: CandidateFinding): Finding {
    const h = c.hypothesis;
    const r = c.reconciled;
    // Prefer the header re-derived from the validated PoC; fall back to the
    // hypothesis when reconciliation didn't run or couldn't be parsed. The
    // class/title/severity/description/dedup-key all reflect what the PoC proves
    // (§triage). The finding ID is the ONE field that does NOT move with the
    // reconciled header: it stays `VIP-${h.id}` — the stable hypothesis identity —
    // because the documented VIPER-COVERED contract and the audit report's
    // exact-id ToB match both assume `finding.id === VIP-${hypothesis.id}`.
    // Deriving it from a re-derived class/title would silently break coverage
    // suppression (a fixed finding marked by its reported id would no longer skip
    // its hypothesis) and lead↔finding matching.
    const cls = r?.class ?? h.class;
    const title = r?.title ?? h.title;
    const brokenInvariant = r ? r.brokenInvariant : h.targetInvariant;
    const inv = this.kb.invariants.find(i => i.id === brokenInvariant);
    const severity = inv?.severityIfBroken ?? "medium";
    const build = this.gateway.build(modelName);
    return {
      id: `VIP-${h.id}`,
      target: target.label,
      block: target.block,
      class: cls,
      severity,
      status: "open",
      title,
      description: r?.description ?? `${h.goal}\n\n${h.rationale}`,
      poc: c.poc,
      profitDelta: c.result.profitDelta,
      honestPriced: c.result.honestPriced,
      brokenInvariant,
      modelsFoundBy: [modelName],
      // The build behind the alias, when the provider reported one this run. Left
      // undefined (not back-filled with modelName) so the UI can tell "unknown
      // build" apart from a build that happens to match the registry name.
      modelBuilds: build ? { [modelName]: [build.model] } : undefined,
      firstFound: new Date().toISOString(),
      suggestedFix: r?.suggestedFix ?? (inv ? `Restore invariant ${inv.id}: ${inv.intent}` : undefined),
    };
  }
}
