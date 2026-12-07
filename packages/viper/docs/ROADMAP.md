# Viper — Improvement Roadmap

Planned improvements surfaced while comparing Viper to the manual "ToB review →
agent-investigates-each-finding" workflow. Ordered by priority. Each item lists
the **problem**, the **approach**, the **files**, rough **effort**, and checkable
tasks. Nothing here is implemented yet unless marked ✅.

Legend: effort **S** ≈ <1h · **M** ≈ half-day · **L** ≈ 1–2 days.

## Skip policy (important)

A hypothesis/finding is **NEVER** permanently skipped because a PoC failed or didn't
compile — a failed run is a *tool* failure, not proof the bug is absent. Run outcomes
only inform **coverage stats** and gentle **class diversification**; they never
suppress. The **only** permanent skip is **committed test coverage**: when a finding
is fixed-with-a-test, or a PoC shows it has no impact, that test is committed to
`packages/hardhat/test-foundry/` carrying a marker:

```solidity
// VIPER-COVERED: <hypothesis-or-finding-id>   optional note
```

Each run scans committed tests for these markers and skips exactly those ids. A PoC
that merely failed to build this run is recorded `inconclusive` and **retried** next
time. (Next step: auto-generate + commit the no-impact / fix-regression test so this
populates itself — see "feed as leads" follow-up below.)

---

## Already shipped this session (context)

- ✅ ToB methodology ported to provider-neutral knowledge (`knowledge/data/tob/`) and injected into every model's recon context.
- ✅ ToB companion-report pass (`engine.tobReport`) → `.viper/reports/tob-*.md`, merged into `report:all`.
- ✅ Hypothesis ledger (`orchestrator/ledger.ts`) — cross-run dedup + avoid-list + coverage.
- ✅ Per-hypothesis resilience (one failed model call no longer aborts the run).
- ✅ Step-by-step progress logging (`engine.pursue`, `pursue.synthesize/run/result/refine/done`, `tobReport.start`).
- ✅ OpenAI provider (`--openai`, `gpt-5.6-sol` default) + `.env` auto-load.
- ✅ P2.1 — HTTP provider retry/backoff (429/5xx); P2.4 — `--max-hypotheses`/`--max-iterations` flags.
- ✅ P4.1 — unit tests (`pnpm test`, node:test via tsx): ledger, report tagging, budget, registry merge, parse, pricing.
- ✅ Operator UX (requested): warez/demoscene live console (`ui.ts`) — banner, per-hypothesis headers, PoC step markers, ToB severity roll-up, verdict box; report **Priority — high & critical** banner with an explicit "no high/critical" clean-bill or high/critical items pulled to the top.

---

## P0 — Report quality ✅ DONE (validation-status split, qualitative section, coverage)

### P0.1 — Tag ToB findings: "PoC-validated" vs "qualitative-only (human review)"  · **M**
**Problem:** The ToB companion report and the execution-validated findings live in
separate sections; a reader can't tell which ToB-flagged issues Viper *proved* vs
which are unproven leads.
**Approach:** Extend the ToB pass to emit, alongside the markdown narrative, a small
structured finding list `[{title, class, severity, pocable}]` (either a second
fenced JSON block in the same call, or a cheap follow-up extraction call over its own
report). At merge time, cross-reference each against the validated finding set by
`findingKey`-style identity (`class` + normalized title). Render a status column:
`✓ PoC-validated` / `○ unproven lead` / `— not PoC-able (see qualitative)`.
**Files:** `engine/prompts.ts` (ask for the JSON block), `engine/engine.ts`
(`tobReport` returns `{markdown, findings}`), `reporting/audit-report.ts` +
`cli.ts` `collectTobReports` (render the status table).
- [ ] ToB pass returns structured findings next to the narrative
- [ ] Cross-reference against validated findings (reuse `consensus.findingKey`)
- [ ] Status table in the merged report; per-finding badge in the appendix

### P0.2 — First-class "needs human review" category  · **S**
**Problem:** Centralization/governance, spec ambiguity, and upgradeability risks
can't reduce to a PoC, so they never become "validated findings" — but they matter.
**Approach:** Classify ToB findings whose `class` is non-PoC-able (governance,
centralization, upgradeability, docs/spec) into a dedicated **"Qualitative findings —
human review required"** report section, so they're not lost against the executed set.
**Files:** `types.ts` (mark non-PoC-able classes), `reporting/audit-report.ts`.
- [ ] Tag non-PoC-able attack classes
- [ ] Dedicated report section; excluded from the "unproven lead" nag

### P0.3 — Coverage section from the ledger  · **S**
**Problem:** A run reports findings but not *how much ground it covered*.
**Approach:** Render `ledger.coverage()` in the report: distinct ideas explored across
N runs, validated count, dead-ends. Turns "0 findings" into "explored 34 distinct
attack ideas, 0 held" — a meaningfully different statement.
**Files:** `reporting/audit-report.ts`, `orchestrator/job.ts` (pass coverage through).
- [ ] Coverage block in the report header

---

## P1 — Ground-truth hardening (the trust boundary)

### P1.2 — Sandbox-owned harness (unforgeable measurement) · **NEXT PRIORITY**
> Concrete design (closes the console-forgery for real): the model writes ONLY an
> attack body — `contract Attack { function attack(address attacker) external { … } }` —
> NOT a full test. The sandbox GENERATES the outer runner it fully controls:
> `contract Runner is ViperBase { function test_exploit() public { _viperStart(attacker);
> new Attack().attack(attacker); _viperEnd(); } }`. Because `_viperEnd()` runs AFTER
> `attack()` returns and the model never authors `test_exploit`, the model cannot emit
> any marker after the sandbox's — combined with last-occurrence parsing, ViperBase's
> emission is provably authoritative. (The model can't override `test_exploit` because
> it doesn't write the runner.) Requires: synthesize/refine prompt asks for the attack
> body only; poc-template generates the runner; sandbox writes both files; forge
> verification. Until then, mitigations bound the risk — see the note below.
>
> _Risk today is bounded, not open:_ `interactsWithProtocol` is a floor for EVERY
> pass, so forged markers alone can't validate a no-op PoC; the measured path is
> strictly STRICTER than self-reported (adds value-conservation), so it does NOT admit
> more false positives than the already-existing self-reported path; and all findings
> are alert-first + human-triaged with the PoC attached for verification.

### P1.2 (superseded framing) — EVM-state measurement
> The `VIPERBASE_*` markers are console output the PoC fully controls, and
> `usesViperBase` is a static regex — neither can PROVE `_viperEnd()` executed or
> that the numbers are real. Mitigations so far: `interactsWithProtocol` floor
> (forged markers alone can't pass a no-op PoC), value-conservation, last-occurrence
> parsing (forged-before-real can't override), comment-stripped source checks, and
> alert-first human triage. Net: the measured path does NOT admit more false
> positives than the self-reported path (both are floored + triaged). The COMPLETE
> fix is measurement the PoC can't influence — read the attacker/protocol balance
> DELTA from EVM state (e.g. `vm.startStateDiffRecording` / trace analysis) in
> sandbox-owned code the PoC doesn't emit — so the trusted number never comes from a
> console line. Bigger change (Solidity + forge trace parsing + verification); do next.

### P1.1 — Sandbox-owned measurement base  · ✅ DONE (additive; 1 live-run check pending)
> Shipped: `ViperBase.sol` (compiles clean) measures the attacker's net token delta
> AND the protocol's balance delta from real balances and emits `VIPERBASE_*`
> markers. The sandbox (`assessOutcome`, pure + unit-tested) trusts these over the
> self-reported `VIPER_*`, and enforces **value conservation** — a measured profit
> must be matched by a protocol drain, so `vm.deal`-minted "profit" is rejected.
> Prompt/template steer PoCs to extend `ViperBase`. Fully **additive**: unmeasured
> PoCs still work via the weaker interacts-with-protocol fallback, so nothing breaks.
> Pending: one end-to-end check that a real exploit PoC measured via `ViperBase`
> passes on a live `forge` run (unit-verified + compiles; not yet run against a real
> discovered exploit).

### P1.1 (original plan) — Sandbox-owned measurement base  · **L**  *(highest-value integrity fix)*
**Problem:** The `VIPER_*` outcome markers are printed by the **model-authored** PoC,
so a hallucinated PoC can `assertTrue(true)` and print a fabricated `VIPER_TOKEN_DELTA`.
The `interactsWithProtocol` guard only kills the trivial case.
**Approach:** Ship a Viper-owned `ViperBase.sol` test base that the PoC MUST extend.
It — not the PoC — measures ground truth: `startAttack()` snapshots the attacker's
balances/state; `endAttack()` computes the net delta and emits it from
sandbox-controlled code; invariant predicates are evaluated by base-contract functions
keyed by `predicateId`, not by the PoC printing a boolean. The sandbox reads the
delta/verdict from the base's emitted event, which the PoC cannot forge. Reject any
PoC that doesn't route its outcome through the base.
**Files:** new `test-foundry/base/ViperBase.sol` (or generated), `sandbox/sandbox.ts`
(parse base-emitted markers, reject PoC-printed ones), `sandbox/poc-template.ts`
(footguns + required base API), `engine/prompts.ts` (instruct use of the base API).
- [ ] `ViperBase` with `startAttack/endAttack` + registered invariant predicates
- [ ] Sandbox trusts only base-emitted measurements; rejects raw `console2` markers
- [ ] Prompt + template updated; regression: fabricated-marker PoC now fails
- [ ] Tests: real exploit passes via base; fabricated one rejected

---

## P2 — Reliability & cost

### P2.1 — Local-CLI robustness (retry/backoff + serialize)  · **M**
**Problem:** Transient `claude -p` failures (timeouts, contention when multiple
processes hit one CLI) surface as hard errors; concurrent runs make it worse.
**Approach:** Add bounded retry-with-backoff around each CLI completion for transient
failures (non-auth, non-budget). Optionally a per-CLI mutex so one Viper process
serializes its own calls. Document "one review at a time" for the local CLIs.
**Files:** `gateway/providers/claude-code.ts`, `gateway/providers/grok-cli.ts`,
`gateway/gateway.ts`.
- [ ] Classify transient vs fatal; retry transient with backoff (cap attempts)
- [ ] Serialize local-CLI calls within a process
- [ ] README note on concurrency

### P2.2 — Source handling · **SUPERSEDED by filesystem navigation**
> The scoping/truncation approach was the wrong tradeoff (an audit tool must not
> drop source). Replaced: the **Claude Code backend now navigates the repo with
> read-only Read/Glob/Grep and reads the ENTIRE Solidity tree itself** — nothing is
> pasted or truncated (verified: it enumerates all of `lib/`, reads full contracts,
> even flags missing files). API backends (grok/openai) embed the **full** source
> (cap raised to a 1.2M-char pathological-size safety valve, not a default). The
> per-hypothesis scoping function was removed.

### P2.2 (original plan) — Targeted per-hypothesis source scoping  · **M**  *(biggest cost/latency win)*
**Problem:** Every synth/refine call ships up to 80k chars of ALL in-scope source.
Latency/cost are super-linear (measured 40k→20s vs 200k→468s/$1.30). Utils.sol (121k)
dominates and is rarely all relevant.
**Approach:** Select the source subset relevant to a hypothesis (by its `class`,
`targetInvariant`, and named contracts) instead of the full blob — e.g. the primary
contract + the specific library functions the invariant touches. Fall back to the
current cap if selection is empty.
**Files:** `engine/engine.ts` (per-hypothesis source selection), `engine/tools.ts`
(source slicing by symbol/section).
- [ ] Relevance-scoped source per hypothesis
- [ ] Measure latency/cost delta vs the 80k baseline

### P2.3 — Slither local fix  · **DEFERRED** (local env blocker, not a Viper bug)
> Investigated: local failure is `crytic-compile returned an empty AST`, NOT the
> earlier-hypothesized `Context.sol` duplicate. `ast=true` in the slither profile
> did not resolve it — the local **foundry 1.0.0 + crytic-compile** combination is
> incompatible on this checkout. CI (clean env) runs Slither fine, and Viper
> degrades cleanly locally (logs "expected locally, runs in CI"). Low value to chase
> further; revisit if the local foundry/crytic-compile versions are bumped.

### P2.3 (original plan) — Slither local fix (build-dir isolation)  · **S**
**Problem:** Slither 0.11.5 throws `Contract Context not found` locally — duplicate
`Context.sol` in `out/` (foundry) and `artifacts/` (hardhat) breaks remapping. Works
in CI. Currently skipped locally (expected, logged clearly).
**Approach:** Point the `slither` foundry profile at a clean, isolated `out/` (or run
Slither against a foundry-only build dir) so there's a single `Context.sol`. Keep the
clean-degrade fallback regardless.
**Files:** `packages/hardhat/foundry.toml` (`[profile.slither]` out dir),
`sandbox/slither.ts` (env/args).
- [ ] Isolated build dir removes the ambiguity locally
- [ ] Verify Slither produces signals locally; CI unchanged

### P2.4 — Expose `--max-hypotheses` / `--max-iterations`  · **S**
**Problem:** The hypothesis cap (6) and refine cap (5) are hardcoded in `makeJob`;
`cmdReview` can't widen a deep sweep.
**Approach:** Parse both flags in `cmdReview`, pass through `makeJob` (already accepts
them). Document the budget interaction.
**Files:** `cli.ts`.
- [ ] `--max-hypotheses N`, `--max-iterations N` flags + help text

---

## P3 — Coverage & intelligence
> Status: **P3.1 ✅** (ledger class-prioritization). **P3.2 ✅** (ensemble
> corroboration: findings found by >1 model are flagged higher-confidence in the
> report; ensemble runs via `--claude --grok --openai`). **P3.3 DEFERRED** — the
> Solodit MCP resolver needs the Solodit MCP server configured/reachable, which
> can't be built or verified without that external dependency. The
> `ExternalFindingResolver` seam + graceful-absence fallback are already in place;
> dropping in a resolver is a small change once the MCP server is available.


### P3.1 — Ledger-informed prioritization + coverage-by-class  · **M**
**Problem:** The ledger only produces an avoid-list; it doesn't steer toward
under-explored attack *classes*.
**Approach:** Track coverage per attack class; bias the hypothesize prompt toward
classes with the least (or least-recent) exploration. Report a per-class coverage grid.
**Files:** `orchestrator/ledger.ts`, `engine/prompts.ts`, `reporting/audit-report.ts`.
- [ ] Per-class coverage in the ledger
- [ ] Prompt bias toward thin classes; per-class grid in report

### P3.2 — Cross-model ensemble hardening  · **M**
**Problem:** `reconcile`/consensus exists but the multi-model path is lightly used.
**Approach:** First-class ensemble runs (`--claude --grok --openai`), reconcile
validated findings across models, and record per-model first-catch provenance (partly
wired). Surface "found by N/M models" as a confidence signal.
**Files:** `gateway/consensus.ts`, `orchestrator/job.ts`, `reporting/audit-report.ts`.
- [ ] Ensemble reconcile + agreement confidence in the report

### P3.3 — Wire Solodit MCP external retrieval  · **M**
**Problem:** `KnowledgeBase.externalResolver` is a stub; real analogous-finding
retrieval (20k+ audits) would sharpen hypotheses.
**Approach:** Implement the Solodit MCP resolver behind the existing interface; fall
back to internal history when absent (already handled).
**Files:** `knowledge/kb.ts` wiring, new resolver module, config/env for MCP.
- [ ] Solodit resolver behind `ExternalFindingResolver`; graceful absence

---

## P4 — Verification (CLAUDE.md: tests ship with features)

### P4.1 — Tests for the new modules  · **M**
**Problem:** Ledger, ToB pass, report merge, and resilience have no unit tests.
**Approach:** Add focused tests: ledger roundtrip/avoid-list/coverage; report-merge
appendix + status tagging; engine resilience (a throwing pursuit is skipped, budget
error re-throws); ToB pass best-effort (undefined on failure).
**Files:** new `packages/viper/test/*` (pick a runner — `tsx --test` / node:test, zero
new deps).
- [ ] Ledger, report-merge, resilience, ToB-pass tests; wire a `pnpm test` script

---

## Suggested sequencing

1. **P0.1–P0.3** — directly answers "show me what's proven vs not" (highest user value, low risk).
2. **P2.3 + P2.4** — quick wins (Slither local, flags).
3. **P2.2** — the cost/latency fix that makes deep runs affordable.
4. **P1.1** — the integrity keystone (removes the fabrication surface).
5. **P2.1, P3.x, P4.1** — reliability, intelligence, and test coverage.
