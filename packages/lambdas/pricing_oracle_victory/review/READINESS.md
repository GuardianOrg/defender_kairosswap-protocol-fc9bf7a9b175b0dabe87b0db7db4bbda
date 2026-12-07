# Pricing lambda — launch readiness

> Snapshot refreshed **2026-08-18**, with the review closed. Companion to `TODO.md` (full
> checklist), `TESTMAP.md` (which test fires when you change what), `GATE.md` (the
> settlement gate — read §0), and `SESSIONS.md` (the review plan). Launch scope: **Aave
> mainnet USDC borrow + supply, Morpho mainnet cbBTC/USDC borrow**. The lambda computes
> 3 feeds × 6 tenors × 2 sides = **36 numbers**; the direction of travel is to *create*
> markets for 30/60/90 only, which is 18. See the tenor question below.

## The short version

**The review is finished and nothing in the lambda blocks launch.** Sessions 0–16 are
closed — conventions, both Aave engines, Morpho, calibration, the settlement gate, the
pipeline, the poster, signing, monitoring, contract compatibility, parameters, and the
rename. 2,426 tests.

Three things are open and **none of them is work this codebase still has to do**:

1. **The signing key has never been checked against the oracle's signer set.** One command
   — `python scripts/preflight.py --live` with the production key. If it is wrong, every
   post is rejected and it reads like a code fault rather than a wiring one. Do this first.
2. **The contracts that READ our premiums are not deployed on mainnet.** We could post
   correctly today and no market could consume it. On Base the 30-day pair points at
   `RiskRateOracle_aave_v3_usdc_borrow_legacy`, which the lambda does not feed.
3. **`ACKNOWLEDGED_*` is unset**, which silently disables the IRM-drift alert rather than
   erroring. Values in `TODO.md` § Session 15.

What was verified against the chain rather than assumed: the deployed oracle's tenor set,
staleness window, per-post change cap, bounds and signature threshold all clear with margin
(`tests/test_contract_compat.py`). Posting cadence was measured over 3.5 years of real Aave
history — 7 posts/day, quote never older than 5.8h against a 24h limit
(`review/cadence.py`).

## Where each feed stands

| feed | pricing model | calibration | what is missing |
|---|---|---|---|
| **Aave USDC borrow** | done | recalibrated 2026-08-13 on the tracked datakit panel: 30,813 hourly rows, 2023-01-27 → 2026-08-12, **34 IRM regimes**. 1/30/60/90 fitted; 180/365 anchor to the 90d cells plus a hand-set cushion — see the open question below | RiskRateOracle address; `active: false` on the mainnet row |
| **Aave USDC supply** | done | **now emitted by `calibrate_aave` itself**, both sides under one `content_hash`. The hand-merge is gone, so a recalibration no longer drops supply | **the supply baseRate contracts are not deployed** — still the critical path |
| **Morpho cbBTC/USDC borrow** | done | recalibrated 2026-08-13 on the datakit panel (16,871 rows → **14,002 inceptions**, up from 5,797), all six tenors, priced off the implied inception state | baseRate oracle address unset; the adapter fails closed until it is set |

All three models are finished and all three now calibrate from tracked, manifest-stamped
panels (`sha256` + `code_version` recorded inside each shipped table). **The gap is
on-chain, and it is concentrated on Aave supply.**

## Review status — by layer, not by session count

The lambda is feature-complete with **2,426 passing tests** (359 before the review began).
This was a verification pass over finished code, not construction. Four layers, all closed:

| layer | what it decides | state |
|---|---|---|
| **Conventions** | whether the units are right — an error here is wrong at all 36 numbers at once, and looks like nothing | **closed.** The bug class it found has now surfaced five times; all five fixed |
| **Models** | whether the numbers are the right size | **closed.** Both Aave engines, the Morpho quote path, calibration, and the settlement gate |
| **Operations** | whether the right number lands, and what happens when it cannot | **closed.** Reads, posting policy, the clamp, the poster, KMS signing, monitoring, and the contract-compatibility sweep |
| **Parameters** | posting cadence, rate-change clamps, staleness bounds | **closed.** Measured rather than argued — see `review/cadence.py`, `thresholds.py`, `trader_cost.py` |

The gate was deliberately last among the model sessions, because it sits on top of the
conventions, the reads and both engines. Its launch decision is `GATE.md §0`: **ship it in
observe mode**, ship 1d behind an LP whitelist, and revisit at $157k of LP collateral in
any gated market — a depth, not a date.

Session 17 (a presentation dry run) and the test triage are the only items left, and
neither gates a launch. Triage is deliberately *after*: it is safe now that the scenario
matrix exists to prove behaviour unchanged, and deleting tests is the wrong thing to do in
the same change that claims the code is ready.

### The bug session 1 found

A market pair reads its reference rate from **two** oracles that quote the same rate in
**different units** — one compounded, one not — and the contract enforces which side gets
which. The lambda knew about one and used it for both, so the receive-fixed premium was in the
wrong unit.

It passed every existing test: the error is ~2bp on a one-year swap at today's rates. It
reaches ~127bp if rates hit 50% — invisible in calm markets, material in exactly the
conditions the premium exists for. Fixed by reading the unit off the oracle instead of
assuming it. Every pay-fixed number is unchanged.

## Built during the review

### Pricing through a governance change (sessions 5–6)

**Widen the spread during a governance-change window.** Aave's rate parameters are changed by
Risk Stewards — a 2-of-2 multisig, ~36h cooldown, **no vote and no timelock**, so no reliable
advance notice. After a change our reference rate takes 12 hours to catch up, and a swap's rate
is locked at entry for its whole term. So a swap opened in that window carries a knowably
wrong rate for all 90 days — the 12 hours is how long the door is open, not how long the error
lasts. Nothing charged for it until then.

Unlike every attack in the settlement-gate analysis, this costs the taker nothing: they are
timing an event, not paying to cause one.

**Implemented** (`models/irm_transition.py`, wired into both Aave engines). Two parts,
both needed — the first does not cover the second:

1. **Width.** The premium used to read the market's state through the *new* curve while the
   reference rate still reflected the old one. It now inverts the blend of the two curves,
   weighted by how much of the window has elapsed. Exact, not approximated.
2. **Level.** The reference rate itself is stale and we cannot change it — the contract reads
   the oracle. So the un-absorbed part of the step is added to the premium, on one side only:
   after a rise the offer was cheap, so widen the offer; after a cut the bid was rich, so
   widen the bid. Sized off the **actual observed parameter change**, which we read, never off
   a configured bound.

A reserve-factor change is handled as a rate change too — governance sets it, and it moves the
supply rate while leaving borrow untouched, so ignoring it would price straight through it on
the one side it affects.

Two residual gaps, both recorded: detection **fails open**, so a provider that cannot serve the
window's start silently returns pre-fix behaviour; and a change that moves and reverts inside
the window is invisible, because detection compares the window's two ends.

### Morpho brought to parity (sessions 7–8)

Morpho now prices off the **state implied by the published baseRate quotes**, not a 24h
sampled mean — the same fix Aave received, and it closes the same hole (a manipulator who
holds a level for *part* of a window moves the sampled mean and the implied state
differently). The adapter refuses to quote rather than fall back to the sampled read; the
sampled value survives only as a divergence alarm. The calibration was moved onto the same
coordinate, which roughly tripled the independent-window count and pulled the thin-data
markup down from ×1.707 to ×1.408 at 365d.

### The non-monotone offer — fixed

The offer premium used to run *down* from 60d to 90d above the kink (3.50% → 2.82%), which is
not defensible as term structure. It traced entirely to the governance add-on being fitted
independently per tenor from thin cells. **Fixed** by `_monotone_regime_in_tenor`, a running
max across tenors applied at load — the same monotonicity prior the model already applied
across utilization, which had simply never been applied across tenor.

## Open question — should long tenors be priced higher or lower?

Worth resolving because it looks contradictory, and both halves are real.

- **Longer tenors dilute spikes.** Settlement is against an *average* rate, and averaging over
  365 days varies far less than over 30. So the rate deviation genuinely shrinks with tenor.
- **Longer tenors do not add exposure per dollar.** Settlement is
  `notional × (realized − fixed) × term/year`. Premium income and potential loss carry the
  *same* term multiplier, so it cancels. The comparison lives purely in rate space.

Taken together: **if the measurement is trusted, the fair premium falls with tenor.** That is
what the calibration finds.

The real objection is different, and it is about credibility rather than risk. Three and a half
years of history gives roughly **forty independent one-month windows and three independent
one-year windows** — and all of them from a single, calm rate regime (Aave USDC's realized
one-year averages stayed inside 4.2%–6.0% throughout). So the long-tenor number is not measured,
it is extrapolated. Morpho is thinner still: **one** independent 365d window, six at 90d.

**The 180/365 markup is therefore an estimation-uncertainty cushion, not a risk term.** That is
a defensible and conservative choice, but it is a judgement, so it should be a decision rather
than an artefact — and it is a large one. 100bp per side at 180d, 200bp per side at 365d.
Measured at 90% utilization: the 90-day quoted spread is 2.21%, the 365-day spread is 6.21%,
and **4.00pp of that 6.21% is the cushion**. Roughly two thirds of the one-year number is a
judgement call rather than a measurement. That is the number to ratify.

One risk *is* genuinely larger at long tenor and is not in the model: over a year the whole
rate environment can shift. The governance add-on prices that at historical frequency, and for
the base rate that frequency is zero events.

**Current direction of travel (unratified): launch 30/60/90 only and defer 180/365.** That
defers rather than drops both thin-data judgements — Aave's cushion and Morpho's
`anchor_conservatism` — making them prerequisites for ever quoting the long tenors instead of
launch-day blockers.

## Other decisions needed

1. **Aave supply's baseRate contracts are not deployed.** Critical path — who owns it?
2. **Ratify or defer the 180/365 cushion** — two thirds of the one-year spread. See above.
3. **Should a parameter that has never changed be charged at zero?** The governance add-on is
   an expected-cost mean, so the base rate and the reserve factor — neither of which has ever
   moved on Aave USDC — charge approximately nothing. Correct arithmetic; open as policy.
4. **The settlement gate ships in observe mode — decided, not open.** `GATE.md §0`,
   2026-08-15. Every row carries `enabled: false` *and* `mode: "observe"`, two independent
   reasons it cannot move a price, and both are pinned by tests. The three items this entry
   used to block on are all closed: the repay lever is modelled, the capacity bound is the
   build-phase constraint each exit lever inherits (to withdraw X you must first have
   supplied X, which lowered `u`), and `outside_yield` was **removed** rather than resolved.
   What is left is the **revisit**, which is not a launch item: at $157k of LP collateral in
   any gated market, decide whether doubling the 30d quote once pools reach $1M is
   acceptable. A depth, not a date.
5. **Does 1d ship, and where?** At 1d above the kink the offer premium is nothing but the 50bp
   floor, while the bid at those same states runs 2.7%–10.2%. 1d is also the cheapest tenor to
   manipulate per unit of payoff. Session 9 owes a head-to-head 1d comparison across the three
   feeds; that comparison decides it.

## Gaps carried knowingly

- **The regime wedge is the only premium term that does not rescale with the IRM.** μ is
  calibrated in *utilization* space and multiplied by live channel slopes at runtime, so it
  self-rescales through any IRM change. The governance wedge is calibrated in *rate* space and
  added unscaled. Because the panel averages regimes with slopes up to `r1 = 0.12` while today's
  is `0.04`, it currently points toward **over**-charging — which is why it was accepted rather
  than fixed. Normalising it per unit of channel slope is the highest-value open model item.
  Full statement and measurements in the lambda `README.md`.
- **Aave's bid can go negative at very low utilization** (worst −2.65% at 365d below u≈0.62 on
  today's IRM). Not clamped, by decision: every on-chain layer guards the premium at ≥0, the
  oracle returns `uint256`, and SwapCore only *adds* it on BUY_FIXED, so no underflow site was
  found. **Caveat: where `lo` is consumed on the floating side was never located** — a
  settlement-path question, open.
- **The base-rate fallback is not sub-basis-point**, contrary to its own comment. Measured:
  +7bp at 1d and −16bp at 365d *at today's rates*, −177bp at 365d and a 50% base. It ignores
  both the reference rate and the tenor. **Morpho has no such rung at all** — it stops instead,
  even though the data it would need (`borrowIndexLive`) exists. Deciding which behaviour is
  right is still open.
- **`K_CONS = 0.5` is unvalidated.** It sets the size of Morpho's thin-data markup and was
  chosen, not measured — same class of judgement as Aave's 200bp/tenor cushion, and it should
  be ratified alongside it. (Resolved 2026-10: retired to 0 for the cbBTC/USDC borrow table;
  the band level, 0.90, is the one conservatism knob, and 180/365 read the 90d cells with a
  markup knob at 0 — the Aave shape.)
- **No calibration automation, by decision.** Recalibration stays a deliberate human step:
  quarterly, plus after any IRM regime change. The blocker that made this risky — supply being
  hand-merged — is now gone, so a recalibration is a single command per feed.

## What is not yet on `dev`

**None of the settlement gate, neither premium table, and no part of the review exists on
`dev`.** `dev` still carries the pre-#1096 lambda (`calibrate_mu`, `mu_table.json`, no
`settlement_gate.py`). Everything above lives on `feat/lambda-v1`, which contains #1096's
branch in full plus 63 commits on top of it. Nothing here has been through review by anyone
else yet.
