# Pricing-oracle lambda — review sessions

> Working document. Companion to `TODO.md`, which says *what* must be true before launch;
> this says *how* we get there. Scoped by the unratified assumptions listed at the top of
> `TODO.md` — the session list changes if they do.

## Why

The lambda was built incrementally and the stack has grown past what one person can hold.
The goal is not clean code — it is that **The protocol lead can defend every one of the 36 posted
numbers, in every scenario, without Claude in the room.**

Two standing rules:

- **Anything that survives only because Claude checked it gets re-derived by the protocol lead.**
  That list is tracked in the ledger and must shrink every session.
- **If we can't print the decomposition for a layer, we didn't understand the layer.**
  Prose understanding is what got us here. A number that has to reconcile can't be
  hand-waved.

## How a session runs

1. **Read the code together.** The protocol lead reads, Claude explains, and interrogates until it
   is clear or we change it.
2. **Write down what it does** and every assumption it makes.
3. **Extend the explainer** to expose that component's contribution to the posted number.
4. **Run it and check** the printed contribution against what the code says by hand.
5. **Fix** whatever doesn't survive.
6. **Triage that component's existing tests** — mark each *keep* / *redundant* /
   *encodes an assumption we're changing*. Mark only; delete at the end.

Steps 3–4 are the confirmation. They compose: after session 5 the explainer prints five
layers, and each new layer must sum correctly with everything already verified — so a
misunderstanding in session 2 surfaces as a mismatch in session 6.

## Artifacts

| artifact | what it is | ends up as |
|---|---|---|
| `REVIEW.md` | one section per component, grown in step 2 | the launch PR body **and** the founders' walkthrough |
| **Explainer** | script that decomposes all 36 numbers for a given scenario | verification instrument, live demo, 2am debugging tool |
| **Scenario suite** | few tests, wide coverage, over the matrix below | the coverage argument that replaces point regression tests |
| **Assumption ledger** | every claim not proven in code, with status | shrinking it is the measure of progress |

Ledger statuses: *proven in code* / *covered by a test the protocol lead trusts* / *accepted, written
down* / *unverified*.

## The explainer prints four stages

Because the posted number is not the computed number:

```
computed → post-or-skip → pre-clamp (maxRateChangeWad) → landed
```

All four appear from v0, stubbed at first. Otherwise we spend sessions explaining a number
that never existed on-chain.

## Scenario matrix

| axis | range | why |
|---|---|---|
| **State** | u from 0 → 100%; `err` for Morpho | the primary axis; the premium's whole job |
| **Rate level** | low / normal / high baseRate | CC space *claims* scale-invariance — a claim to test, not assume |
| **IRM regime** | current params + a plausible governance change | the μ table is calibrated on one regime |
| **Degraded** | baseRate read fails; quorum drops to 1 provider; oracle stale; μ bucket extrapolated (`n_eff = 0`); pool unreadable | where fail-open vs fail-closed is actually decided |
| **Gate** | off / on × pool depth | the additive third term |

For every cell, all 36 numbers must be:

1. **Ordered** — `offer ≥ baseRate ≥ bid`, both premiums ≥ 0, never crossed.
2. **Explainable** — you can say why it is that size and why it moves as it does.
3. **Well-behaved** — continuous and monotone where it should be; saturating, not running away.

## Sessions

| # | session | reads | lines | kind |
|---|---|---|---|---|
| 0 | **Orientation** — one tick end to end; explainer v0 (four stages, undecomposed); agree the scenario matrix. **DONE** — findings in `TODO.md` | `handler`, `orchestrator`, `adapter`, `run_local` | 800 | — |
| 1 | **Rate conventions** — cross-cutting; includes bumped vs raw baseRate | — | — | model |
| 2 | **Config & market registry** — what defines a market, env vs data, what fails closed at import | `config.py/.json` | 470 | pipeline |
| 3 | **Read integrity** — quorum, anchor pinning, fail-open vs fail-closed | `quorum`, `quorum_reader` | 630 | pipeline |
| 4 | **Protocol reads** | `aave_live`, `morpho_live`, `morpho_reads`, `tenor_oracle`, `kairos_pool`, `rpc` | 1,330 | pipeline |
| 5 | **Aave engine I** — borrow, μ table, buckets, interpolation | `risk_premium` | ~500 | model |
| 6 | **Aave engine II** — supply engine, offer anchors, TWAR-implied utilization | `risk_premium` | ~525 | model |
| 7 | **Morpho quote path** — cc_v4, band, manipulation cap, scenario ramp, **+ implied state (session-0 finding)** | `adapters/morpho/*` | 660 | model |
| 8 | **Calibration** — where the numbers come from, regeneration, automation | `calibrate_mu`, μ artifacts | 594 | model |
| 9 | **Settlement gate** — model, wiring, open assumptions | `settlement_gate`, `adapter` | 780 | model |
| 10 | **Posting policy + clamp** — `decide_post`, `_clamp_rate_changes` | `posting_policy`, `poster` (part) | ~500 | pipeline |
| 11 | **Poster mechanics** — gate read, tx build, archive | `poster` (rest), `archive` | ~525 | pipeline |
| 12 | **Signing** | `kms_signer` | 599 | pipeline |
| 13 | **Monitoring** — short | `anomaly`, `slack` | 535 | pipeline |
| 14 | **Compatibility sweep** — what we post vs what SwapCore consumes, end to end | contracts as reference | — | both |
| 15 | **Parameter setting** — driven by scenario-suite output | — | — | both |
| 16 | **Rename to v1 + cleanup** — see the naming list below | everything | — | — |
| 17 | **Presentation dry run** — the protocol lead presents, Claude plays the founder | `REVIEW.md` | — | — |

**Model logic** answers *is the number right?* · **Pipeline** answers *does the right
number land, and what happens when it can't?* Both are needed, because "every scenario"
includes the degraded ones, and those are all pipeline.

## Ordering notes

- **0 and 1 come first.** Orientation is cheap and gives the map. Conventions come next
  because a convention error is the one class of bug that makes every downstream number
  silently wrong — finding one changes what the rest of the review is even looking at.
- **The gate is deliberately late (9).** It is the least trusted piece, but it sits on top
  of the conventions, the reads and the engines. Reviewing it first means reviewing it twice.
- **Parameters (15) come after the model sessions**, because they can only be chosen once
  the scenario suite shows how the lambda actually behaves.
- **Rename (16) is late** — it touches everything and is much cheaper once the shape is settled.

Short sessions: 2, 13, 16. Long: 4, 5–7, 10–11.
Never cut: **1, 7, 9, 10, 14** — conventions, the most-iterated model, the gate, the clamp,
and contract compatibility.

## Rename list (session 16) — DONE 2026-08-17

Names that did not say what the thing is.

| was | problem | now |
|---|---|---|
| `models/mu_table.json` | specifically `aave-mainnet-usdc`, but the pool key was INSIDE the json and not in the filename | `premium_table_aave_mainnet_usdc.json`, matching Morpho |
| `mu` / "μ table" | μ conventionally means a mean; these cells hold **quantiles of a mean** — the 5th/95th percentile of *(mean forward utilization over T) − (utilization at inception)*, per channel. The name said half of it | field is `util_deltas`; the artifact is the **premium table** everywhere, including 48 prose sites across 16 files |
| `cc_v3` / `cc_v4` | Morpho model versions — `cc` for the continuously-compounded space, `v3`/`v4` for iteration order. Said when it was written, not what it does | **`persistence-centered`** and **`rate-centered`** — named for where the band sits, which is the whole difference between them |

Bare `μ` survives as mathematical notation (`μ quantiles`, `μ math`). That was never
the problem; the artifact's *name* was.

**It was cheaper than the note here predicted.** The warning said renaming would touch
the artifact filenames, the loaders' defaults and the `content_hash` provenance. By the
time we got here the table renames were already done, the schema string had already
become `kairos.premium_table.morpho.v1`, and all 49 `cc_v*` sites turned out to be
**prose — zero live identifiers.** `content_hash` covers the `cells` block only, so it
is byte-identical on both tables: proof no calibrated number moved.

Two `cc_v3`/`cc_v4` mentions are kept ON PURPOSE, one in each Morpho header, saying what
the old names were. Older commits, PRs and the closed #1035 discussion use them, and a
rename that makes its own history unsearchable trades one confusion for another.

The two historical schema strings in `test_table_schema_pinned` are also kept verbatim —
they are the real values an older calibrator wrote, and that test is what turns such a
table away.
