# @se-2/viper — Kairos Viper Bot

> A scheduled, **execution-grounded** AI security reviewer for KairosSwap. An LLM
> agent hypothesizes attacks, writes proof-of-concept exploits, and runs them
> against a fork of live state. **Only PoCs that actually extract value or break
> an invariant are reported** — no hallucinated findings.

Two properties define the design:

1. **The model is a swappable component.** Every model call goes through a
   provider-agnostic gateway with a model registry. Adding a model is a registry
   row + credentials, not a rebuild — and each newly-promoted model re-runs the
   back-catalog to surface bugs the prior model missed.

   **Local CLIs are first-class, no API key.** The primary backends are your
   local `claude` (Claude Code) and `grok` (Grok Build) CLIs, driven headless on
   your existing subscription — `viper review` uses Claude by default, `--grok`
   switches to Grok, and API keys are the exception. Both run with all
   execution/IO tools disabled from a neutral cwd, so the untrusted contract
   source they read can't make them act. Models: `claude-code-sonnet` (default),
   `claude-code-opus`, `claude-code-fable` (most capable — best for the
   cross-contract/economic attacks), `grok-cli`. All are 1M-token context.

   The local-Claude rows pin **version-agnostic aliases with the 1M suffix**
   (`opus[1m]`, `sonnet[1m]`) rather than a dated build. The CLI resolves the
   alias to the newest model of that tier, so a new Opus needs no registry edit,
   and `[1m]` selects the 1M-context variant (the bare alias serves the smaller
   default window). Because the id is a moving target, every run records the
   build that actually answered — read back from the CLI's `modelUsage` — and
   stamps it onto findings, ToB reports, and the audit report, so the board shows
   `claude-code-opus (claude-opus-5[1m])` and an old finding keeps naming the
   build that found it.
2. **The durable asset is the methodology, not the model.** What we own and
   compound is the KairosSwap threat model, invariant catalog, attack playbook,
   and finding history (`src/knowledge/`).

Built on the proven patterns rather than greenfielding the agent loop: A1
(arXiv 2507.05558), ReX / "Prompt to Pwn" (arXiv 2508.01371), and plan-execute
auditing (arXiv 2505.15242 / LISA 2509.24698).

---

## Quickstart

```bash
# From the repo root (installs workspace deps):
pnpm install

# Run the M0 skeleton loop end-to-end — no API keys, no Foundry required.
# Uses the mock provider + a clearly-labelled sandbox simulator.
pnpm --filter @se-2/viper demo

# Score a model on the internal benchmark and apply the promotion gate.
pnpm --filter @se-2/viper benchmark --model mock

# Inspect the model registry.
pnpm --filter @se-2/viper registry

# Run a review using your LOCAL Claude Code CLI (no API key; needs Foundry for
# ground truth). --grok uses the local Grok CLI instead; both can be combined.
pnpm --filter @se-2/viper review --claude --budget 25
pnpm --filter @se-2/viper review --grok
pnpm --filter @se-2/viper review --models claude-code-fable   # most capable

# Run with a deep property-fuzz campaign seeding hypotheses (needs Foundry):
pnpm --filter @se-2/viper review --deep-fuzz

# Write a full audit report from the finding store (replaces the manual
# "prompt a model with the ToB skill" flow):
pnpm --filter @se-2/viper report --target SwapCore@kairos
```

`demo` proves the whole control flow — recon → hypothesize → synthesize PoC →
execute → honest pricing → reconcile → diff → report — with zero external
dependencies. See "Ground truth vs simulation" below for what that does and
doesn't prove.

---

## Architecture (§3 of the build plan)

```
A. Orchestrator/Scheduler   src/orchestrator/{scheduler,job}.ts
B. Model Gateway            src/gateway/{gateway,registry,budget,consensus}.ts + providers/
C. Knowledge Base           src/knowledge/{kb,invariants,playbook,findings-seed}.ts + data/
D. Agentic Review Engine    src/engine/{engine,tools,prompts,parse}.ts
E. Validation Sandbox       src/sandbox/{sandbox,forge,pricing,poc-template}.ts
F. Benchmark + Eval         src/benchmark/{harness,cases}.ts
G. Reporting/Triage/Diff    src/reporting/{store,report}.ts
H. Safety/Governance        src/safety/sanitize.ts + budget caps + egress allowlist
```

The **plan-execute loop** (`src/engine/engine.ts`) owns the phase structure and
the deterministic ground-truth arm (the sandbox). The model is called only at the
two genuinely generative points — hypothesis enumeration and PoC
synthesis/refinement. Everything else is deterministic. That structure is what
makes LLM output trustworthy (§2.5).

### The seven agent tools (§4)

`src/engine/tools.ts` implements the tool contracts: `resolve_and_read_code`,
`read_state`, `fork`, `write_and_run_poc`, `check_invariant`, `query_findings`,
`record_finding`, plus `run_static_analysis` and `run_fuzz_campaign`. All target
source is fetched here and **fenced as untrusted data** before it ever reaches a
prompt.

## Security tooling: Slither + fuzzing (Trail of Bits)

Viper integrates the Trail of Bits toolchain in the roles the build plan assigns:

- **Slither** (`src/sandbox/slither.ts`) — static analysis as a **recon context
  signal**, not the deliverable (§1). Its findings are fed to the hypothesize
  phase as leads; the agent still has to prove exploitability with an executed
  PoC. Runs when `slither` is on PATH; skipped gracefully otherwise.
- **Property fuzzing** (`src/sandbox/fuzzing.ts`) — a second execution-grounded
  validation arm behind one interface: the grounded default amplifies the repo's
  **existing** Foundry invariant suite (`test-foundry/invariants/` +
  `handlers/SwapHandler.sol`) with high runs/depth; **Echidna** and **Medusa**
  activate when their binary + a harness are present. A fuzzer counterexample
  becomes a seed hypothesis the model minimizes into a clean, priced PoC.
- **Audit report** (`src/reporting/audit-report.ts`, `viper report`) — generates
  a full markdown report from validated findings + a **coverage appendix** stating
  exactly which tools ran. This automates the "prompt a model with the ToB skill,
  then write a report" flow, but grounded in executed code.

**Where each tool belongs (CI vs. Viper) is documented in
[`docs/CI_VS_VIPER.md`](docs/CI_VS_VIPER.md)** — the short version: deterministic,
fast, reliably-green checks gate PRs (Slither-on-new, Foundry invariants, halmos);
non-deterministic discovery (LLM synthesis, deep fuzzing) runs in Viper / nightly
and files issues instead of blocking. A proposed advisory CI workflow is provided
at `.github/workflows/security.yaml`.

---

## Milestone status (§8)

This package is the **M0 skeleton with M1 knowledge + interfaces for M2–M6**.
Honest maturity per milestone:

| Milestone | Status | Notes |
|-----------|--------|-------|
| **M0** Skeleton loop | ✅ runnable | `demo` runs orchestrator → gateway → engine → sandbox → report end-to-end. Real ground truth needs Foundry (see below). |
| **M1** KB + context | ✅ substantive | Threat model, 13-entry invariant catalog, 14-class playbook, Octane finding history — all grounded in real contracts. Solodit MCP wired as an optional resolver. |
| **M2** Full agentic engine | 🟡 structured | Plan-execute loop + full toolset + refinement implemented. Reproduction rate on the Octane back-catalog is TBD — needs a real model + Foundry to measure the baseline X. |
| **M3** Model-eval + registry | ✅ implemented | Internal benchmark, eval harness, registry, promotion policy, back-catalog re-run trigger all present. |
| **M4** Ensemble + consensus | ✅ implemented | Multi-model runs + `reconcile`/`consensusFindings`. Adding a model is a registry row. |
| **M5** Scheduling + reporting | 🟡 logic done | Trigger routing, weekly cron spec, diff, console/Slack/GitHub-issue formatting, triage write-back. Cron/webhook *wiring* is environment-specific (§9). |
| **M6** Safety hardening | 🟡 core done | Injection isolation (fenced untrusted data), budget caps (hard ceiling), egress allowlist. Guardian-pause hook is alert-first and not yet wired. |

### Ground truth vs simulation

The sandbox (`src/sandbox/sandbox.ts`) is the arbiter: a finding does not exist
until a PoC compiles, runs, and its profit/invariant assertion passes **under
honest, bounded-capital pricing**. When the `forge` toolchain is present it runs
real Foundry tests against the KairosSwap project (`packages/hardhat/`) — the same
`BaseTest` fixture the audit suite uses.

When `forge` is **absent** (CI without the toolchain, a laptop), the sandbox
degrades to an **explicitly labelled simulation**: `PocResult.simulated === true`,
and the default simulation refuses to fabricate a pass. The `demo` injects a
simulator so the control flow is demonstrable offline — but a simulated pass is
**not** a validated finding. Install Foundry to get ground truth.

---

## The model-upgrade workflow (§5) — the headline feature

```
detect → benchmark → gate → back-catalog re-run → record
```

1. A new model becomes available → `Scheduler.onNewModel(name)`.
2. It is scored on the **internal benchmark** (`src/benchmark/`): detection rate,
   FP rate, iters-to-PoC, $ cost.
3. The **promotion gate** (`ModelRegistry.evaluatePromotion`) promotes it only if
   it beats the incumbent on detection **with no precision regression**, within
   budget.
4. On promotion, the **full back-catalog re-runs against the new model** — a bug
   the prior model missed may now surface. Anything new pages a human.
5. The registry records which findings the model was **first to catch**
   (capability provenance).

The internal benchmark is what makes this trustworthy: public benchmarks measure
general capability; ours measures capability **on KairosSwap** and guards against
a "smarter" model that is actually worse on our surface — including methodology
regressions, since it re-runs on playbook/invariant changes too.

---

## Economic realism (§2.3)

`src/sandbox/pricing.ts` closes the gap ReX flags between oracle-validated
exploitability and a real economic attack:

- attacker capital is **bounded** (default $1M-equivalent ceiling);
- flash-loan fees are **charged** on borrowed notional;
- value residuals are priced at an **honest, independent reference** (configurable
  haircut) — on-fork mint value is not realizable 1:1;
- a finding requires **positive net value after pricing** OR a **broken
  invariant**.

---

## Safety / governance (§3H)

- **Prompt-injection isolation** (`src/safety/sanitize.ts`): every byte fetched
  from a target is fenced as inert `<untrusted>` data and never treated as an
  instruction. A malicious comment in target code cannot redirect the objective.
- **Budget caps** (`src/gateway/budget.ts`): a hard USD ceiling per run; the next
  model call throws and the job aborts once the cap is reached.
- **Sandbox egress allowlist**: the fork container may reach only the fork RPC and
  the model provider.
- **Alert-first**: no autonomous on-chain action. Validated findings route to a
  human; the guardian-pause hook requires human acknowledgment.

---

## Decisions still open (§9)

These are Vincent's to confirm; the code has sensible defaults but they are
placeholders:

- **Model set + providers + $ caps** at launch (registry seed in
  `src/gateway/registry.ts`; caps in `.env`).
- **Fork provider**: local Anvil vs Tenderly Virtual TestNets
  (`VIPER_FORK_PROVIDER`).
- **External benchmark set** (§6c): the VERITE/SCONE subset is a placeholder in
  `src/benchmark/cases.ts`.
- **Findings reconciliation** with the existing Octane history / tracker (the
  seed in `src/knowledge/findings-seed.ts` is transcribed from the audit fixlog).
- **Host split**: pi5 for scheduler/monitor, cloud for heavy review jobs.

---

## Non-goals (§1)

Not a static-analyzer product · deterministic fuzzing is the validation
substrate, not the product · not a real-time mempool monitor (buy
Hexagate/Hypernative) · own contracts only, on forks, never live txs ·
alert-first, no autonomous on-chain action beyond an opt-in guardian pause.
