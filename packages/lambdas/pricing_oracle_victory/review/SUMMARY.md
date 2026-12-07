# Pricing lambda — what changed, and what to trust

> One read-through before looking at the diff. Companion docs: `TESTMAP.md` (which test
> fires when you change what), `GATE.md` (the settlement gate — §0 is the launch
> decision), `TODO.md` (every finding and every open item), `READINESS.md` (per-market
> status). PR #1117.

## The claim

**The pricing engine is finished and safe to run.** Sixteen review sessions over every
line that turns a lending market into a swap quote — the model, the reads, the posting
path, signing, monitoring, and compatibility with the deployed contracts. 2,426 tests.

Three things are open. None is work this codebase still has to do; all three are the
wiring step, and the check for each is already written (§ Open items).

## How the number is built

Six stages per market, every 15 minutes:

1. **Read** — two independent RPC providers, cross-checked, pinned to one block. They
   disagree, the tick is skipped rather than guessed.
2. **Locate** — the market's state, derived from the base rate we are quoting on top of.
3. **Look up** — what rates have historically done from that state over that tenor, from
   each protocol's own history (Aave: 30,813 hourly windows since 2023; Morpho: 14,002
   inceptions since 2025).
4. **Compose** — offer and bid, each off its own base rate in its own units, neither
   allowed to cross the market rate.
5. **Guard** — floors, the kink anchors (both engines), the settlement surcharge.
6. **Post** — on a material move or a 6h heartbeat, clamped to what the contract accepts,
   signed via KMS.

The premium itself is: **path risk** (where utilization goes — both protocols) +
**curve risk** (where the rate curve drifts underneath it — Morpho only) + **governance
risk** (the curve being changed mid-swap — Aave only) + **guards**, which can only widen.

### Four design decisions worth knowing

Each removes a class of error rather than correcting for it.

| choice | consequence |
|---|---|
| **Empirical** — price off the rate paths that actually happened, per tenor and per starting state | no volatility parameter to be wrong about |
| **Implied-state coordinate** — file history by the state implied by the rate we quote on top of, not by average utilization (averaging does not commute with a kinked curve) | the premium measures the same thing it is charged against, *and* a deliberately shaped path cannot file itself under a cheaper bucket |
| **One rate space** — assemble in continuously-compounded rates, convert to charged form exactly once per side | a table calibrated at 4% is still correct at 50%; rate level stops being a calibration axis |
| **Anchored floor** — below the kink the offer holds at the kink rate rather than tracking the market down | supplying into the pool for a few hours cannot buy a cheaper fixed rate (measured: +56bp for ~$1k before this existed) |

Two of these are pricing decisions and two are defences, and they are the same decisions.

### Aave and Morpho: one skeleton, one extra term

Aave's curve is fixed by governance, so one thing moves — utilization — and there is one
empirical distribution. Morpho continuously re-centres its own curve, so two things move
independently: utilization, and the curve underneath it. Two distributions, combined in
quadrature because they are independent.

The difference in the model is exactly the difference in the protocols. The Morpho term
rests on ordinary flow being unable to hold the curve away from target for long; the decay
is measured at ~3 days, and it is the load-bearing assumption on that side.

## What the review found

Two findings in shipped code, both of which passed every test that existed, and neither
of which was visible at today's rates.

**A rate-basis error, five times.** A rate can be written raw or with compounding folded
in, and the two sides of a market pair read different ones — we were using one for both.
~2bp at a 4% base on 90d; **321bp at 50%**, which is the regime the premium exists for.
All five fixed, and the rate's form now lives in the parameter names so a call site cannot
pass the wrong one silently. The signature is pinned in a test: 0.03bp at 1d, 36bp at 365d.

**A free parameter that was the answer, not an input.** The manipulation model asked what
an attacker's capital would have earned elsewhere. Unobservable, and it decided the result
by itself — at 0% the safe LP depth was $665k; at 5% nothing was safe at any depth.
Removed. The real cost of moving a rate is the yield your own size destroys, which is
measurable from live state every tick.

Also: pricing through a governance change is now charged (Aave's Risk Stewards move
parameters with no vote and no timelock, our reference rate lags 12h, and a swap's rate is
locked at entry). Both feeds were recalibrated from manifest-stamped panels with `sha256`
and `code_version` recorded inside each shipped table. Morpho now prices off the implied
state and fails closed rather than falling back. Four findings from the automated review
were fixed on 2026-08-17 — all four had passed the full suite, which is why they survived.

## Protected, monitored, assumed

Every known weakness sits in one of three columns.

**Protected — a guard in the code.** The anchor below the kink. A cap at the manipulable
state, so moving the pool never buys a better quote. A minimum spread per side. Reads that
fail closed. A clamp mirroring the contract's own limits so a post is never silently
rejected.

**Monitored — an alarm that fires.** IRM change against an acknowledged baseline. Pool and
reserve config drift. Pricing outside the table's support. A quote hitting the contract's
bounds or change cap. A post refused (which means the quote is frozen). Degraded quorum.
Low signer balance. All page every tick, deduplicated on the condition rather than the
message.

**Assumed — written down, unhedged.** That organic flow cannot hold a market at an extreme
for long. That nobody reacts to a manipulation (which makes attacks look *cheaper*, so we
over-charge rather than under). That the 180/365d cushions stand in for calibration not
done — which is why those tenors are not in the launch set. That a rate curve which
changes and reverts inside one 12h window is invisible to the endpoint search.

The first of those does the most work: if it is wrong, the pricing table and the
manipulation defence go blind to the same scenario at the same moment. **That correlation
is the thing most worth challenging.**

## The settlement gate

Buy a swap at an honest price, then hold utilization high so it settles on a rate you
created. Holding Aave USDC at 94% takes ~$48M of borrowing and ~$89k of carry over 30
days; it starts to pay above **$157k of LP collateral** in the 30d market. Below that the
surcharge is zero by construction.

**It ships in observe mode** — computes in full, logs and archives what it would have
charged, does not touch a price. Every launch pool is far below break-even where the
charge is zero anyway, so observing costs nothing and buys real data. Revisit at $157k in
any gated market — a depth, not a date. Reasoning in `GATE.md §0`.

The honest limit: it defends against someone who *builds* a position to attack. Against
someone already holding one, no pool size is safe and no size-based defence helps.

## How to verify it without reading 19k lines

Four instruments. `TESTMAP.md` has the detail and an "if you change X, run Y" table.

| | what it holds |
|---|---|
| **Scenario matrix** (`tests/test_scenario_matrix.py`) | 288 numbers — 6 tenors × 2 sides × 24 market states, as a committed snapshot. A pricing change produces a **diff** naming the cell and the size of the move. |
| **Golden** (`tests/test_golden.py`) | a real recorded mainnet tick, replayed offline through the real adapter |
| **Contract compat** (`tests/test_contract_compat.py`) | the posted curve against the deployed oracle's constructor args — tenor set, staleness window, change cap, bounds, signer threshold. No RPC needed. |
| **Preflight** (`scripts/preflight.py --live`) | everything a live post needs, as code — fails before a deploy rather than after |

The other 555 test functions are the accumulated record of bugs found, grouped in
`TESTMAP.md` by what they defend. Triage is scheduled and deliberately not in this PR:
safe now that the matrix exists to prove behaviour unchanged, and the wrong thing to do in
the same change that claims the code is ready.

**Verified against the chain rather than assumed:** the deployed oracle's parameters all
clear with margin. Posting cadence was measured by replaying 3.5 years of real history —
7 posts/day, quote never older than 5.8h against a 24h limit (`review/cadence.py`).

## Open items

1. **Confirm the signing key is one the oracle trusts.** `preflight --live` with the
   production key. Until it runs, a wrong or rotated key would reject every post and read
   like a code fault rather than a wiring one. **Do this first — it is one command.**
2. **The contracts that read our premiums are not deployed on mainnet.** We could post
   correctly today and no market could consume it. On Base the 30-day pair points at
   `RiskRateOracle_aave_v3_usdc_borrow_legacy`, which this lambda does not feed.
3. **`ACKNOWLEDGED_*` is unset**, which silently disables the IRM-drift alert rather than
   erroring. Values are in `TODO.md` § Session 15.

Everything above was produced and tested **without a single deployed contract**
— deliberately, because the model is the expensive part and addresses are the cheap last
step. That order is what let the whole thing be reviewed now rather than after a
deployment queue.

## Reading the PR

94 files, 96 commits. Suggested order:

1. `review/READINESS.md` — per-market status and what blocks launch
2. `models/risk_premium.py` — the Aave engine and the four design decisions above
3. `adapters/morpho/adapter.py` — the header explains the extra term and why the
   persistence-centred predecessor was retired
4. `models/settlement_gate.py` + `review/GATE.md §0` — the manipulation surcharge
5. `tests/test_scenario_matrix.py` and its golden JSON — the 288 numbers
6. `output/poster.py` — the posting path, the clamp, revert handling

`research/` carries 7 files: the two derived panels the shipped tables calibrate from,
pinned so a table can be reproduced from this repo, plus manifests and ignore rules.
