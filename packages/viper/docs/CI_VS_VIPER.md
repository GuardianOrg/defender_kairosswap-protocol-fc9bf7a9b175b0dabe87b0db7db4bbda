# What belongs in CI vs. what belongs in Viper

> The question this answers: you already run a strong deterministic test suite in
> CI, and you want to add Slither + fuzzing + LLM-driven review. Where does each
> piece go, and why?

## The one axis that decides everything

Sort every check by three coupled properties:

| Property | CI wants | Viper wants |
|----------|----------|-------------|
| **Determinism** | Same input → same result, every time | Non-deterministic (LLM + long fuzz campaigns) is fine |
| **Cost / latency** | Seconds–few minutes | Minutes–hours, dollars per run |
| **Relationship to merge** | **Blocks** the PR — must be reliably green | **Never blocks** — advisory, human-triaged |
| **Job** | Prevent **regressions** of known properties | **Discover** new bug classes |

A flaky or slow gate erodes trust and gets bypassed — your own `CLAUDE.md` says
*"CI must pass before merging — fix failing tests, don't skip them."* So the rule
is: **only deterministic, fast, reliably-green checks may block a PR.** Everything
exploratory, expensive, or non-deterministic runs on a schedule or in Viper and
files issues instead of blocking.

## Three tiers

```
Tier 1 — CI gate (per-PR, deterministic, fast, BLOCKS merge)
Tier 2 — Scheduled deep checks (nightly/weekly, non-blocking, files issues)
Tier 3 — Viper (scheduled + event, LLM, expensive, exploratory, human-triaged)
```

### Tier 1 — CI gate (blocks PRs)

Already in `lint.yaml` today — keep:
- `forge test -vvv` (unit + integration + **stateful invariants** in `test-foundry/invariants/` via `handlers/SwapHandler.sol`)
- `halmos` symbolic proofs (pinned 0.3.3)
- Hardhat Mocha/Chai suite, gas report, lint, typecheck, Next.js prod build

**Add to Tier 1:**
- **Slither — gate on NEW high/medium** vs a committed triage baseline
  (`slither . --triage-mode` produces `slither.db.json`; the action fails only on
  *new* high/med). Deterministic, ~1 minute. This is the missing static-analysis
  gate.
- *(optional)* **Echidna/Medusa corpus REPLAY** — replay the committed corpus in
  assertion mode with a **short, fixed** test limit. This is regression, not
  discovery: it re-checks that yesterday's counterexamples still can't happen.
  Deterministic and fast because it replays a corpus rather than searching.

### Tier 2 — Scheduled deep checks (nightly/weekly, non-blocking)

- **Echidna / Medusa deep campaigns** — long test limits, novel corpus
  *discovery*. Too slow and too non-deterministic to gate a PR. Runs nightly,
  opens an issue on a new counterexample.
- **Amplified Foundry invariants** — same handlers as Tier 1, but high
  `runs`/`depth` (Viper's `FoundryInvariantFuzzer` sets `FOUNDRY_INVARIANT_RUNS`
  / `FOUNDRY_INVARIANT_DEPTH`).

### Tier 3 — Viper (this package)

- LLM hypothesis → PoC synthesis → **execution on a fork** → honest,
  bounded-capital pricing. This is the product; it is inherently non-deterministic
  and expensive, and it reviews **live deployed state** (CI is mock-based).
- Slither/Aderyn output consumed as **recon context** (the full firehose, incl.
  low/info) — *not* a gate.
- Echidna/Medusa deep campaigns as a **seed source**: a counterexample becomes a
  hypothesis the model minimizes into a clean, priced PoC.
- Cross-model ensemble, back-catalog re-runs on new models, and the **audit
  report** (`viper report`) — the automated replacement for the manual
  "prompt-a-model-with-the-ToB-skill" flow.

## Same tool, two modes

The confusion to avoid: Slither and Echidna/Medusa appear in **both** CI and
Viper, but in different modes.

| Tool | In CI (Tier 1/2) | In Viper (Tier 3) |
|------|------------------|-------------------|
| **Slither** | Gate on *new* high/med vs baseline (deterministic, blocking) | Full findings incl. low/info as LLM recon context (advisory) |
| **Echidna / Medusa** | Short **corpus replay** (regression, deterministic) | Long **discovery** campaigns; failures seed LLM PoCs |
| **Foundry invariants** | `forge test`, `[invariant] runs=256 depth=50` (fast) | Amplified runs/depth for deep search |
| **Halmos** | Bounded symbolic proofs (already gating) | Could target model-proposed properties |
| **LLM exploit synthesis** | ❌ never (non-deterministic, expensive) | ✅ the core |

## The feedback loop (the important part)

**Viper discovers; CI locks in.** CI should never be where you *find* a new class
of bug — that's non-deterministic by nature. The loop is:

```
Viper finds a new exploit / broken property
   → human triages and confirms
   → the property is codified as a Foundry invariant (or Echidna/Medusa harness)
   → that harness is promoted into Tier 1 CI as a permanent regression gate
   → the finding + fix is written back into Viper's knowledge base
```

So Viper's output has two sinks: an **alert** (issue/report) *and* a **new
permanent CI gate**. This is why the invariant catalog
(`src/knowledge/invariants.ts`) stores each invariant as a *testable predicate* —
it's meant to graduate into a committed harness.

## Concrete recommendation for this repo

1. **Add `.github/workflows/security.yaml`** (provided, advisory-first):
   - a **Slither** job on PRs — starts in *advisory* mode (uploads SARIF to the
     Security tab, `continue-on-error: true`) so it never breaks existing PRs;
     flip to gating (`fail-on: high`, then a triaged baseline) once you've cleared
     the initial baseline.
   - a **nightly deep-fuzz** job (`schedule` + `workflow_dispatch`) that runs the
     amplified Foundry invariants and, when harnesses exist, Echidna/Medusa.
2. **Leave `lint.yaml` as-is** — it's the deterministic core and already good.
3. **Run Viper out-of-band** — weekly cron + on deploy/param/new-model, in the
   cloud (not on the PR path), posting to Slack/GitHub issues.
4. **Activate the provided fuzz harness** — `packages/viper/fuzz/` ships a
   `ViperFuzzHarness.sol` + `medusa.json` + `echidna.yaml` covering the solvency /
   locked-le-total / share-price-floor invariants. Run `packages/viper/fuzz/activate.sh`
   to copy it in and **compile-verify with `forge build`** (it's staged rather than
   committed into `test-foundry/` precisely so an unverified harness can't break the
   `foundry-tests` gate). Viper's fuzzing arm then auto-detects it, and the nightly
   `deep-fuzz` job runs Medusa.

The dividing line, stated once: **if a check can fail for a reason unrelated to
the PR's diff, it must not block the PR.** LLM review and discovery fuzzing can;
so they live in Viper and Tier 2, never Tier 1.
