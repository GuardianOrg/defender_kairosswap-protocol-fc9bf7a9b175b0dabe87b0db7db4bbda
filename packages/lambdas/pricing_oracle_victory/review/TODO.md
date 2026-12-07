# Pricing-oracle lambda — pre-launch TODO

> Working document for the lambda review. Written by the protocol lead + Claude to stay on track
> across sessions. **Not a team decision record** — see "Working assumptions" below.

## Working assumptions (the protocol lead, 2026-08-07)

Set by the protocol lead for review purposes. **Not ratified with the founders** — deliberately
not asked yet, so the review can start. Revisit before the launch PR.

| # | assumption | firmness |
|---|---|---|
| 1 | Launch feeds are Aave mainnet USDC borrow + supply and Morpho mainnet cbBTC/USDC borrow | assume for now |
| 2 | Deployment state is **out of scope** — `aave-base` runs for testing, and what is or isn't live is not a review concern. Focus is the lambda's correctness | firm |
| 3 | ~~All six tenors launch, **including 1d**~~ **SUPERSEDED — see "Launch tenor scope" below** | revised 2026-08-11 |
| 4 | ~~The **settlement gate ships ENABLED**, with the "accept the closure" surcharge policy~~ **SUPERSEDED by session 9 — it ships in `observe` mode, `GATE.md §0`** | revised 2026-08-15 |
| 5 | **baseRate v1.1 filter is POST-launch** — so the μ tables stay calibrated against the unfiltered rate and v1.1 is not a review session | firm |
| 6 | `v1` names the μ tables and the pricing model. "baseRate v1.1" is a separate thing, post-launch, so the two do not collide | firm |

**Consequence of #4, as revised:** shipping in `observe` mode makes the gate's remaining
items **conditional on ever flipping to `enforce`**, not blocking on launch. They are
marked as such below.

## Scope (per assumptions 1 and 3)

Three rate feeds, six tenors each, two sides each:

| feed | side | tenors |
|---|---|---|
| Aave mainnet USDC | borrow | 1, 30, 60, 90, 180, 365 |
| Aave mainnet USDC | supply | 1, 30, 60, 90, 180, 365 |
| Morpho mainnet cbBTC/USDC | borrow | 1, 30, 60, 90, 180, 365 |

**3 × 6 × 2 = 36 numbers.** That is what the lambda computes. What actually gets QUOTED
at launch is narrower — see below.

## Launch tenor scope (the protocol lead + the quant lead, 2026-08-11 — supersedes assumption 3)

Not yet ratified with the founder. Direction of travel:

- **Launch quoting 30 / 60 / 90 only.** The tenors with real calibrated evidence on both
  protocols.
- **1d is a try-the-product tenor**, not a serious risk transfer — small size, short
  commitment, low barrier to a first trade.
- **But 1d is the most exposed to settlement manipulation.** The attack is cheapest per
  unit of payoff at the shortest tenor: the manipulator holds a level for hours rather
  than months, so the carry they pay is small against a full tenor's mispricing. With the
  settlement gate switched on, 1d lands in a bind — either the surcharge is large enough
  to be safe and the quote is **too expensive to trade**, or it is small enough to trade
  and the tenor is **too risky to offer**.
- **The quant lead's proposal: quote 1d on Morpho only, IF Morpho 1d is measurably more
  manipulation-resistant than Aave borrow/supply 1d.** Plausible on the mechanics — the
  ratchet works against a held level rather than with it — but it is a claim to measure,
  not assume.
- **180d and 365d are deferred**, to be quoted once there is more confidence in the model.

  This **defers, and does not drop**, two open items: Aave's 200bp/tenor cushion (roughly
  two thirds of the 365d spread) and Morpho's `anchor_conservatism` ×1.707 over **zero**
  independent 365d windows. Both still have to be settled — they are now **prerequisites
  for ever quoting 180d/365d** rather than blockers on launch day. Deferring the tenors
  buys time to do them properly; it is not a reason to stop doing them. They stay on this
  list, unticked.

**Consequence — this becomes a session 9 deliverable.** The gate session must produce a
head-to-head 1d manipulation comparison across the three feeds: cost to move the state,
surcharge required, and what the quote looks like after it. That comparison is what
decides whether 1d ships anywhere, and if so where.

**Consequence for scope.** Quoting 30/60/90 on three feeds is 18 numbers; plus Morpho 1d
if it survives the comparison, 20. The lambda still computes all 36 — the narrowing is in
which market pairs get created, not in the model.

## The bar

**Defend every one of the 36 numbers, in every scenario.** For each number:

1. What inputs produced it, traceable to a block.
2. What turned those inputs into it.
3. Where its constants came from — dated, and regenerable.
4. What it does at the boundaries: extreme utilization, stale oracle, degraded RPC,
   extrapolated μ bucket, unreadable pool.
5. What would make it wrong.

Note the number that must be defended is the one that **lands on-chain**, not the one the
model computes. Four stages sit between them:

```
computed → post-or-skip decision → pre-clamp (maxRateChangeWad) → contract validate → landed
```

## Fixed context — read against, not reviewed

- **baseRate contracts.** Aave 12h TWAR; Morpho 24h TWAR blended toward `rateAtTarget`
  by `w(T)`. Taken as given.
- **Utilization fee.** Computed on-chain by `SwapCore.seasonedUtilizationFee`, not by the
  lambda. Shown in the explainer as a contract-sourced line; not a review component.
- **SwapCore / Views.** Reference for the compatibility sweep only.

## Branch state

#1096 (`fix/premium-offer-floor-and-twar-u`) stays an **unmerged draft** — decided with
the quant lead. The launch PR comes from a new branch carrying its 21 commits forward; #1096 is
then closed as superseded. For pricing purposes that branch head already *is* the whole
lambda: `dev` has only moved `deploy/deploy.sh` since.

---

## Blocking — correctness

- [ ] **The calibration inputs are reproducible but unbacked.** The panel that produced
      `mu_table.json` is tracked on the LOCAL-ONLY branch `baseRate_model` at
      `research/aave/v1/cache/` (`…utilization.csv` + `…variable_borrow_index.csv`, 29,355
      lines each; `irm_regimes_full.csv`, 35 lines). Both reconcile exactly with the table's
      `panel.rows: 29354` / `n_irm_regimes: 34`, and the filenames match `calibrate_mu`'s
      `--util/--vbi/--irm` one-for-one, so the exact producing command is known. Morpho's
      panel is on the same branch (`research/morpho/v1/cache/`, 16,425 rows).

      There is no `origin/baseRate_model`. The protocol lead does not want to push it. **Then the
      requirement is off-machine redundancy by some other route** — the three Aave CSVs are
      ~4.7MB — plus:

      **WORSE THAN RECORDED (session 8 step 0): it is not just the data, it is the CODE.**
      `research/morpho/v1/calibration/` on this branch contains ONLY `__pycache__/` and
      `.pytest_cache/`. `git ls-files research/morpho research/aave` returns **zero** files —
      nothing under either is tracked, and it is not gitignored, it is genuinely absent.
      The Morpho calibrator (`calibrate.py`, `panel.py`, `persistence.py`,
      `run_calibrate.py`, two test files — ~124KB) exists only on local `baseRate_model`.
      **So the Morpho table cannot be regenerated from this repo at all.** The `.pyc` files
      are a decompilation-grade net, not a plan.

      Aave is fine: `models/calibrate_mu.py` is committed in the lambda and was run end to
      end during the session-8 basis check.

      **Decided separation (2026-08-11).** Three kinds of thing live under `research/`, and
      the repo already implements this for Aave — Morpho is the inconsistency:

      | kind | example | home | status |
      |---|---|---|---|
      | fetch | `research/datakit/` | tracked in `research/` | done, both protocols |
      | calibrate | `models/calibrate_mu.py` | **in the lambda, beside the table** | Aave yes, Morpho NO |
      | explore | the `pricing_model_*` notebooks | stays research, preserved not maintained | local only |

      The calibrator belongs in the lambda because it produces a SHIPPED artifact: the table
      carries a `content_hash`, the code computing that hash is in the lambda, and versioning
      producer and artifact separately makes the hash prove nothing about provenance. The
      notebooks do not, because nothing in production reads them and they carry
      numpy/pandas/jupyter, which the quote path deliberately excludes (web3 + boto3 only).

      Note this weakens the objection to pushing: the calibrator is a BUILD TOOL for a
      shipped artifact, not exploratory research. Porting it fixes the bus factor on the
      piece that matters without pushing anything else.

      **Port plan:** `calibrate.py` → `models/calibrate_morpho.py`; whatever of `panel.py` it
      needs (the datakit may already cover the fetch half); check
      `research/.../persistence.py` against the lambda's existing
      `adapters/morpho/persistence.py` for divergence; the two test files → `tests/`.
      Do NOT port `quote.py` (already ported as `compute_sided_premiums`), `figures.py`, or
      `smoothing_sweep.py`. **Separate files, not merged** — the two calibrations share the
      idea and almost nothing concrete (different forecast target, state coordinate, and
      output schema entirely). Rename `calibrate_mu.py` → `calibrate_aave.py` at the same
      time; only 4 import sites, all tests.
- [ ] **Stamp provenance into the μ tables.** (Largely solved by calibrating from the
      datakit's derived artifact — carry its manifest sha256 / code_version /
      derivation_version into the table.) Today the table carries `calibrated_at` and a
      `content_hash` — but that hash covers `n_min`, the tenors, the μ block and the regime
      blocks, i.e. it proves the borrow and supply calibrations agree with each other. It
      says NOTHING about which data produced them. Add: a hash per input file, the datakit
      version, and the producing commit. Without it, tracing a shipped table back to its
      inputs is archaeology (it took a 20-minute search to find `baseRate_model`).

- [ ] **Rate convention audit.** CC / charged / APY / index at every conversion boundary.
- [x] **Split baseRate oracle compatibility.** `IndexBaseRateV1` (bumped) vs
      `RawIndexBaseRateV1` (raw). Answered in session 1 and fixed: they did NOT agree —
      `lo` was composed in the bumped basis and subtracted from the raw quote. See the
      findings section.
- [ ] **Recalibrate on latest data** — Aave borrow + supply, Morpho. Automate if the
      datakit supports it.

      **SPECIFICATION (session 7): recalibrate in the IMPLIED coordinate, not the sampled
      one.** The recalibration is happening regardless; this says how. Session 5 switched
      Aave *pricing* from the sampled mean utilization to the TWAR-implied state, but the
      table still files every historical inception by the **sampled** coordinate — so the
      live pipeline reads a bucket that history was never filed under. Measured on the
      datakit panel (2023-01-27 → 2026-07-29, 30,076 regime-stable 12h windows):

      | | borrow | supply |
      |---|---|---|
      | median (implied − sampled) | +0.006pp | +0.026pp |
      | mean | +0.124pp | +0.188pp |
      | p95 / p99 | +0.78 / +2.58pp | +1.06 / +2.72pp |
      | rows landing in a DIFFERENT bucket | **10.83%** | **10.75%** |

      The median agrees, so the typical hour is unaffected — but the difference is
      **one-directional** (implied ≥ sampled, as Jensen predicts) and about one hour in nine
      changes bucket. The population shift concentrates at the kink: `[-5,0)` goes
      6007 → 4091 inceptions, `[0,+5)` goes 2242 → 3777.

      Re-running the full calibration in the implied coordinate and diffing posted numbers
      at u=0.915 (bp):

      | | 1d | 30d | 60d | 90d | 180d | 365d |
      |---|---|---|---|---|---|---|
      | borrow `up` | −32.4 | −28.4 | −6.5 | −16.8 | −16.8 | −16.8 |
      | borrow `lo` | +0.0 | +8.4 | +20.9 | +21.7 | +21.7 | +21.7 |

      Direction matters: the correct table quotes a **smaller offer premium** and a **larger
      bid premium**, so today the offer is up to 32bp over-conservative and **the bid is up
      to 27bp thin**. Roughly spread-neutral, but the bid sits on the wrong side of it.

      It is also right on the merits, not merely consistent: a shaped window at pricing time
      then maps to the bucket whose historical members shared its implied state — the whole
      point of using implied.

      Mechanically clean: `u_incept` is a plain panel column every downstream step reads, so
      the calibration runs unchanged with it swapped (verified end to end).

      **Open sub-decision.** The μ block is SHARED between borrow and supply (only the regime
      wedge is per-side), but borrow-implied and supply-implied are different numbers — they
      invert different indices. So "file by implied" needs "implied by which side?". They
      differ by ~0.06pp on average, so probably immaterial, but pick deliberately. The supply
      row above used the borrow inversion and is indicative only.

      **Session 7 extends this to Morpho** — switching Morpho to implied state creates the
      identical mismatch there, so recalibrate both tables in one pass.
- [x] **Port the supply wedge into `calibrate_mu`. DONE.** The writer emitted
      `"regime": {"borrow": …}` only; the shipped supply block had been fitted separately
      and merged by hand, so re-running the calibration would have yielded a table the
      supply engine fails closed on. `compute_regime_premium` now takes `side` and measures
      the wedge where it lands — through `·u·(1-RF)` for supply — and `calibrate` emits both
      blocks off one panel and one hash.
      **NOT BLOCKED — the data was already here.** The datakit ALREADY emits
      what is needed: `reserve_factors` is a raw dataset (from `ReserveFactorChanged`) and
      the derived `panel_1h` carries `reserve_factor` per block under schema
      `aave-panel-v2`. RF is deliberately NOT on `irm_regimes` — it is event-triggered and
      unaligned to IRM regimes — so `load_panel` reads it from the utilization/panel file,
      with the regime timeline only as a fallback.

      The loose `panel_1h.csv` on disk is a stale v1 export with no RF — but
      `derived/panel_1h.parquet` (2026-07-29, `aave-panel-v2`, 30,475 rows) has it, plus a
      manifest carrying sha256 / code_version / derivation_version. `calibrate_mu` could
      not read parquet at all, which is why this looked like a data gap: **the calibration
      input path and the datakit output path had diverged.**

      `load_datakit_panel` + `--panel` now read the derived artifact directly. Verified end
      to end: calibrating from the parquet emits BOTH regime blocks, panel 2023-01-27 →
      2026-07-29. Using it also closes the provenance item below — a table calibrated from a
      manifested artifact is traceable, where one calibrated from loose CSVs is not.

      Note the shipped table (2026-06-19) came from the legacy CSVs on `baseRate_model`,
      NOT from the datakit store. The next recalibration should use `--panel`.
      **Decision (the protocol lead): do NOT automate calibration.** Recalibration stays a deliberate,
      human-run step. Cadence when it is run: quarterly as a baseline, and event-driven
      after an IRM regime change (a new kink changes which buckets the history populates).
- [x] **Scenario test suite — DONE 2026-08-17.** `tests/test_golden.py` replays a real
      recorded mainnet tick (block 25,763,401, 2-of-2 quorum) through the real adapter and
      snapshots every posted number; `tests/test_scenario_matrix.py` sweeps the dials —
      288 numbers — and asserts the shape invariants (ordered, bounded, and the premium
      never amplifies a base-rate move by more than 1.591x measured / 2.5x asserted).
      Recorder: `scripts/record_tick.py`. Two findings from building it: sweeping
      `u_incept` changes NOTHING (pricing keys off the baseRate-implied state), and the
      recorder must capture RPC failures because Aave's V3.0-getter revert is how the V3.1
      fallback is selected. Still open underneath: Morpho has no fixture (its adapter fails
      closed without MorphoBaseRateV1, and it is still commented out of handler.ADAPTERS),
      and both Aave fixtures pin the index-reconstruction path because no baseRate oracle
      address is configured. Original spec kept below.

      **Sequenced AFTER session 6** (the protocol lead, 2026-08-10). A golden recorded before the supply
      engine is walked would be invalidated by it and re-recorded anyway; built after, it
      covers both Aave engines correctly, once. The supply path is not unguarded in the
      meantime — `test_supply_premium.py` and `test_supply_regime_wedge.py` cover a session's
      worth of localized change.

      **Shape, decided 2026-08-10.** Today's 413 tests are all UNIT tests written while
      building each piece, and every one hand-builds its own inputs. Every module is imported
      by at least one test, so module coverage is not the gap. The gaps are:
      no recorded chain data anywhere in `tests/`, and nothing that runs `handler` end to end.
      A composition change today turns ~30 unit tests red without ever telling you *which of
      the 36 numbers moved, and by how much*. Three artifacts, in order:

      1. **The golden.** Record one real tick's chain reads to a fixture, replay through the
         REAL handler, snapshot the 36 numbers plus each intermediate layer (implied util →
         μ quantile → anchor → widening → composed premium). Turns every future change into a
         reviewable diff. Two side effects: it retires the hand-built-input pattern, and
         **it IS the explainer** — same artifact, one build, so the explainer stops being a
         separate slot.
      2. **The scenario matrix.** Same replay with the state dials swept: below/above kink,
         IRM transition on/off, base oracle down, stale data, extreme utilization, RF change.
         Snapshot the table. That is "every scenario" made re-runnable instead of claimed.
      3. **Then triage** (see non-blocking below) — mechanical once 1 and 2 exist, because a
         unit test can be dropped and the golden checked for whether it still catches the thing.
- [x] **Settlement gate — ships in `observe` mode (assumption 4 as revised), so none of the
      following blocks launch.** All four are closed; the launch decision is `GATE.md §0`.
      - [x] the missing **repay** lever (shrinking `B` lowers `u`, so it is a crash route) —
            modelled, `settlement_gate.py`
      - [x] a **capacity bound** on the free levers — you can only withdraw what you
            supplied and repay what you borrowed; without it "free" means unlimited and
            break-even is $0 at every depth. Now the build-phase constraint each exit lever
            inherits: each can only undo the move its own build phase created
      - [x] resolve **`outside_yield`** — **removed**, not resolved. It was the answer rather
            than an input (at 0% safe LP depth was $665k, at 5% no depth was safe).
            `cost_to_hold` prices manipulation off the yield your own size destroys, which is
            observable every tick. Do not let it back in through `cost_multiplier`, which
            means market reaction only
      - [x] confirm at session 9 that it protects **well without over-protecting** — the
            answer was `observe`: the surcharge is zero below break-even ($157k/$164k/$191k
            at 30/60/90) and every launch pool is far under it, so `enforce` and `observe` do
            the same thing on day one while `observe` buys real data
      Remaining, and conditional on flipping to `enforce` rather than on launch: the §0
      revisit at $157k of LP collateral in any gated market.

## Session 15 — parameters (2026-08-17)

Measured with `review/thresholds.py` and `review/trader_cost.py`, both runnable.

### The post thresholds, in the units of the thing they were built to filter

`POST_INCREASE = 5bp` / `POST_DECREASE = 15bp` were chosen against a known behaviour: a
large Aave USDC depositor cycling out and back in around midnight, which the premium
sometimes captured and sometimes did not. The bars are in basis points of premium; the
depositor is in utilization. Converted:

| Aave u | premium sensitivity | 5bp bar fires at | 15bp bar fires at |
|---|---|---|---|
| 0.70–0.90 | ~4.4bp per 1pp of u | **1.15pp** | **3.45pp** |
| 0.92 (the kink) | ~125bp per 1pp of u | **0.04pp** | **0.12pp** |
| 0.95 | ~125bp per 1pp (bid side) | 0.04pp | 0.12pp |

**Below the kink the bars work as intended.** A round trip of ≤1pp swings the premium
under 5bp — neither bar fires, the quote does not move. That is the design doing its job.

**At and above the kink they cannot work at any setting.** The premium moves ~125bp per
1pp of utilization there, so even a 0.1pp wiggle clears the 5bp bar and 0.2pp clears
both. Filtering a depositor at the kink would need bars in the hundreds of bp, which
would make the quote useless. **Aave USDC mainnet sits at the kink.** The thresholds are
therefore not the instrument for this problem in the regime we actually launch into.

**And the asymmetry does not smooth — it ratchets.** Three regimes, not two:

- swing < 5bp → neither bar fires, quote unchanged (**damped**)
- 5–15bp → the rise posts, the fall does not → **the quote steps up and stays up** until
  something moves it down 15bp
- \> 15bp → both fire, the full round trip is posted (**no damping at all**)

The middle band is the one worth naming out loud. It is LP-conservative, which is the
right direction, but "resolves the fluctuation" is not what it does — it keeps the peak.

- [ ] **Decision:** keep 5/15 (they are harmless and correct below the kink), or accept
      that a kink-sitting market is unfiltered and stop treating these as the answer to
      the depositor. Recommend keeping them and not claiming more than they do.

### Total cost to a trader — the check nobody had run

`swapRate = baseRate + utilizationFee + riskPremium`, all additive on the same leg, then
charged `notional × rate × term / (leverage × YEAR)`. **No double-count and no gap** —
the three price different things (the market rate, Kairos pool scarcity, rate-path risk).
At Aave u=0.92, Kairos pool 50% utilized, 1× leverage, per $1M of notional:

| tenor | base | utilFee | premium | TOTAL | on $1M |
|---|---|---|---|---|---|
| 30d | 400.7bp | 50bp | 99.7bp | 550bp | $4,523 |
| 90d | 402.0bp | 50bp | 127.6bp | 580bp | $14,290 |
| 365d | 408.1bp | 50bp | 332.1bp | 790bp | $79,022 |

At u=0.95 the total reaches 1320bp / $132k on $1M at 365d. The premium is **14–43% of
what the trader pays**; the rest is the base rate. Worth having that ratio ready.

**One property to be ready to explain, because it looks wrong and is not.** The premium
is *larger* at u=0.70 (172bp at 1d) than at the kink (76bp). That is not "low
utilization is riskier". Below the kink the offer is **re-anchored to the kink rate**
(`risk_premium.py`, the crash-side manipulation guard: without it the offer tracks
baseRate down without limit and a few hours of supplying buys a cheaper fixed rate —
measured +56bp for ~$1k). So `base + premium` is deliberately near-flat below the kink,
and the premium is the *distance to the anchor*, not a risk estimate. The number to
quote is the total, not the premium.

### Alert baselines — the values to hand over

`ACKNOWLEDGED_*` unset does not error; it **silently disables** the IRM-drift alert. Read
off the live pool (recorded tick, `irm 0x9ec6F081…`):

```
ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_U_KINK=0.92
ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_SLOPE1=0.04
ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_SLOPE2=0.1
ACKNOWLEDGED_AAVE_MAINNET_USDC_BORROW_BASE_RATE=0.0
```

All four must be set or the alert stays disarmed. The supply market shares the pool and
therefore the same four values under its own key. The sibling pool/reserve baseline
(`data.aave_live.ACKNOWLEDGED_POOL_CONFIG`) lives in code and is **already populated**
for mainnet and Base USDC — `pool_revision 11, premium_to_protocol 10000, premium_total
5, reserve_factor 1000`, matching the live read. Nothing to do there.

- [ ] Confirm these four go into the production lambda env.

### Still open

- [x] `maxRateChangeWad`, `maxAgeSec`, `tenorBuckets` — **answered by session 14.** All
      three are deployed, verified on-chain, and clear with margin. Nothing to choose.

## Blocking — parameters to tune

Cannot be chosen until the scenario suite shows how big the lambda's moves actually are,
how often, and how fast it must converge after a regime change.

- [x] `maxRateChangeWad`, `maxAgeSec`, `tenorBuckets` — RiskRateOracle deployment.
      **`maxAgeSec` is now CHECKED, not assumed** (2026-08-17): `scripts/preflight.py`
      compares it against `HEARTBEAT_HOURS` before a deploy, and
      `poster._warn_if_heartbeat_outlives_the_quote` pages if the on-chain value is ever
      changed to something shorter than our posting cadence. The old comment "must stay
      well under maxAgeSec" was an assumption about a number nothing had ever read; if it
      were violated the oracle would report `isValid=false` to consumers while the lambda
      logged nothing wrong, because nothing IS wrong on its side — there was no drift, so
      it correctly chose not to post.
- [ ] `POST_INCREASE_THRESHOLD_BPS`, `POST_DECREASE_THRESHOLD_BPS`, `HEARTBEAT_HOURS` —
      lambda env, runtime-tunable. Preflight warns if the decrease bar drops below the
      increase bar, which would silently invert the intended asymmetry.
- [ ] `ACKNOWLEDGED_*` IRM baselines and `ACKNOWLEDGED_POOL_CONFIG` per market — arms the
      drift alerts; unset means the alert is silently disabled.
- [ ] **Sanity-check the total cost to a trader.** Risk premium, utilization fee, and the
      settlement surcharge all stack additively on the same leg. Check they neither
      double-count nor leave a gap.

## Blocking — deployment-environment checks

- [x] **`POST_NETWORK` is unset in production.** *Resolved by removal (per-chain
      schedules, 2026-09): the chain is in the event payload and every oracle reads and
      posts on it; there is no redirect to leave on.*
- [ ] **`RUN_ARCHIVE_BUCKET` is set in production.** Unset means no forensic record of any
      run at all. (Believed set — confirm.)
- [ ] **Base decision: LEAVE ACTIVE as a test market.** It prices off a table calibrated on
      mainnet Aave USDC and is not separately calibrated. Accepted knowingly; no Base
      table needed.
- [ ] **Every `BASE_RATE_ORACLE_<KEY>` points at the market pair's BUY_FIXED base oracle**
      (the compounded one on a `Cumulative` pair), not the raw twin. The lambda now reads
      `isCompoundedTenorQuote()` and composes off it, so a raw address no longer mis-prices
      silently — but on a Cumulative market it would make BOTH premiums raw, and the fixed
      side would be short the whole bump: 12.7bp at 5%/365d, 1487bp at 50%. Confirm by
      reading `markets(<fixedMarketId>).baseSwapRateOracle` on SwapCore and diffing against
      the env var, per market. Cheap, and the only check that closes this end to end.

## Session 14 — compatibility sweep (2026-08-17)

What we post vs what SwapCore consumes, measured against the **deployed** contracts
rather than against the deploy scripts. Pinned in `tests/test_contract_compat.py`
(reads `packages/hardhat/deployments/<net>/*.json`) and checked live by
`scripts/preflight.py --live`.

**Read this first.** The parameters of the oracle we post to appear in **no deploy
script in the repo.** `deploy/dev/21_deploy_risk_rate_oracle.ts` configures a
different, older oracle (`RiskRateOracle_aave_usdc`) with much tighter values — 100bp
change cap, 1000bp bound, 4h cadence. The oracle the lambda actually targets
(`RiskRateOracle_aave_v3_usdc_borrow`, identical args on mainnet and Base) exists only
as a deployments artifact. Reading the script to answer "what are our oracle
parameters?" gives a confidently wrong answer — it did here, and the resulting
"`maxRateChangeWad` is too tight" finding was wrong. **Deployments artifact or an
on-chain read; never the deploy script.**

### The numbers, verified on-chain (Base, `0xae996E…`, args identical on mainnet)

| parameter | deployed | what we do | verdict |
|---|---|---|---|
| `tenorBuckets` | `[1, 30, 60, 90, 180, 365]d` | same, same order | ✅ exact |
| `maxAgeSec` | 24h | 6h heartbeat | ✅ 4× margin |
| `minUpdateIntervalSec` | 10 min | 15 min tick | ✅ clears |
| `maxRateChangeWad` | ±2000bp/post | worst adjacent-state move **1018bp** | ✅ one post |
| `maxRateBoundWad` | 10000bp | max premium anywhere **1286bp** | ✅ 7.8× headroom |
| `minRateBoundWad` | **50bp** | model `FLOOR_PREMIUM` **50bp** | ⚠️ exact tie |
| `requiredSignatures` | 1 | one KMS key | ✅ |
| `isPaused` | false | — | ✅ |

Every posting-path parameter clears. The remaining findings are structural.

- [ ] **F1 — the floor and the bound are the same number, in two repos, connected by
      nothing.** `FLOOR_PREMIUM = 50bp` and `minRateBoundWad = 50bp`. `_validateRateVector`
      reverts `RateExceedsBounds` on `rate < minRateBoundWad`, and the revert takes the
      **whole post** — six tenors, both sides — not just the offending number. 10% of
      scenario-matrix cells sit exactly at the floor, so there is no slack to absorb a
      change. Lowering the model floor is an ordinary pricing decision; it would arm a
      total posting failure whose only symptom is the oracle going stale 24h later.
      *Now pinned by `test_the_model_floor_is_not_below_the_oracle_bound` and reported by
      the preflight.* Decide whether the tie is intended, or move one side to leave margin.

- [x] **F2 — nothing checks that our signer is the oracle's signer.** *`deploy.sh` now
      calls `isSigner(<KMS-derived address>)` on every enabled oracle before building and
      hard-fails on `false` (2026-09).* The authorized
      signer is `0x75e6754903125d606A544ee30b010b60f5a0Da35`, `requiredSignatures = 1`.
      The lambda derives its address from `KMS_ORACLE_SIGNER_KEY_ID` at runtime and no
      config field records the expected address, so a wrong or rotated key is invisible
      until the first live post reverts `UnauthorizedSigner` — every post, forever, with
      the failure looking like a posting bug rather than a wiring one. *`preflight --live`
      now calls `isSigner()` with the KMS-derived address and BLOCKs on mismatch.* **Run
      it with the production key before launch — this is the single most likely launch-day
      failure and the cheapest to close.**

- [ ] **F3 — mainnet has no premium consumer at all, and Base's 30d consumer is wired to
      the wrong oracle.** SwapCore reads premiums through `UpgradableSidedPremiumOracle`,
      one wrapper per (tenor, side), via a tenor-less `getRate()`. Deployed:
      - **mainnet: none.** Nothing can consume what we post there.
      - **Base: four** — `1d_up`/`1d_lo` → `0xae996E…` (the oracle the lambda feeds), but
        `30d_up`/`30d_lo` → `0x0072b8C4…` = **`RiskRateOracle_aave_v3_usdc_borrow_legacy`**,
        which the lambda does *not* post to. A Base 30d market prices its premium off a
        stale legacy oracle while our fresh 30d number sits unread in the current one.
      - 60/90/180/365 have no wrapper on either chain — we post them and nobody reads them.

- [ ] **F4 — `defaultTenorSeconds` is not tied to `swapTerm`.** The wrapper pins one tenor
      at construction; `Utils.probeOraclesForMarketCreation` only checks that
      `getRate()` returns valid. A 90d market pointed at the 30d wrapper would price 90d
      risk at the 30d premium — silently, permanently, with no revert at creation or at
      buy. Contract-side; at minimum, verify the linkage per market before launch.

- [ ] **F5 — a paused oracle is invisible to us.** `isPausable = true`. While paused,
      `getRate()` returns `isValid = false` → `buySwap` reverts E605 for every market on
      that oracle, while the lambda keeps posting and reports itself healthy. *`preflight
      --live` now reads `isPaused()`;* nothing checks it per tick.

- [ ] **F6 — order of operations at launch: post before creating markets.**
      `_getRatesInternalWith` returns `isValid = false` while `earliestUpdate == 0`, and
      `probeOraclesForMarketCreation` reverts **E605** on an invalid premium read. So
      `createMarket` cannot succeed until the lambda has landed at least one post to the
      oracle the wrappers point at. This ordering is not written down anywhere else.

## Sessions 11 + 12 — poster mechanics and signing (2026-08-17)

`output/poster.py` (post path), `output/archive.py`, `output/kms_signer.py`. One real
bug, three accepted risks, one decision.

### Fixed

- [x] **`_decode_revert` read the wrong hex.** It scraped the *first* `0x…` blob in the
      exception string. Providers routinely put other hex first — the `from` address in
      an echoed tx dict, the contract address in a prose message — so two of three
      plausible error shapes decoded to `None`. Reproduced before the fix; the tests
      that pin it are the shapes themselves, not a synthetic payload.

      The cost was not cosmetic. An undecoded revert is classified as *transient*, so
      the caller (a) burned the full retry budget on a cause that cannot change in
      seconds, and (b) never reached `_page_if_rate_change_too_large` — **the one alert
      that exists to say the quote is frozen and drifting toward staleness.** A
      `RateChangeTooLarge` bounce could have gone unpaged for a whole heartbeat.

      Now scans every blob and matches on the SELECTOR. A 20-byte address cannot
      collide with a known error selector except by 1-in-4-billion accident.

- [x] **Stale comment in `apy_float_to_wad`** claiming `minRateBoundWad` is 0. It is
      50bp, and the zero-clip survives only because the clamp lifts it (session 14 F1).

### Accepted — write down, do not fix before launch

- [x] **P1 — legacy gas pricing on EIP-1559 chains.** *Fixed 2026-09: type-2 transactions
      (`_fee_fields`: 2×baseFee + tip, tip floored per chain by `min_priority_fee_gwei`);
      `legacy_gas: true` in config.json keeps type-0 for a chain that needs it.* The poster sets `gasPrice =
      w3.eth.gas_price * 1.1` and never uses `maxFeePerGas`, so every post is a type-0
      transaction. Base and mainnet are both 1559. It works, but during a base-fee
      spike a 10% buffer over the *legacy-equivalent* estimate can be underpriced and
      the tx sits. `kms_signer.sign_transaction` already handles typed transactions —
      only the poster's tx dict would change. Deferred because the failure is bounded:
      the tx is stuck, not wrong, and the next tick retries against a 24h window.

- [x] **P2 — a stuck transaction wedges posting until it clears.** *Fixed 2026-09: the
      nonce is read at `pending`; a receipt timeout REPLACES at the queue head with a
      ≥12.5% bump over what we last bid (capped at `MAX_FEE_BASE_MULT`×baseFee, `REPLACE_MAX`
      bumps); `nonce too low` / `underpriced` / `already known` are cheap re-reads.
      Tests: `tests/test_poster_send.py`.* Nonce comes from
      `get_transaction_count(latest)`, so a pending tx is *replaced* rather than queued
      behind — correct — but the replacement is priced from the current network price,
      not from the stuck tx's price. If gas has fallen since, every replacement is
      "underpriced" and bounces until the original mines or drops. It does page (the
      orchestrator raises), and there are ~96 ticks inside one staleness window, so
      this is a noisy inconvenience rather than an outage. Fixing it properly means a
      gas-escalation policy, which is more machinery than the risk warrants today.

- [x] **P3 — `estimate_gas` is called twice.** *Fixed 2026-09: `build_transaction`'s
      estimate is the only one; replacements reuse it.* `build_transaction` already estimates
      when `gas` is absent, so line ~919 is a second identical RPC round trip. Harmless,
      one extra call per attempt. Cleanup, session 16.

### Signing — what is now proven, and what still is not

`test_observed_at_digest.py` cross-checked the digest against `eth_account`'s
independent EIP-712 encoder. That proves the hand-rolled builder is *correct EIP-712*.
It did **not** prove it is *this contract's* EIP-712: the domain name, the version and
every field name were fed to both sides from the same Python constants, so a drift
from `RiskRateOracle.sol` would have moved both together and stayed green. Exactly the
session-14 failure mode, one layer down.

`tests/test_signing_against_contract.py` closes it, and adds the bytes:

- The typehash string is **extracted from `RiskRateOracle.sol`** and hashed — a field
  renamed or reordered on the Solidity side now fails here rather than as
  `UnauthorizedSigner` on the first live post (which reads like a key problem, not a
  schema one).
- The EIP-712 domain name and version are read from the same source.
- The signed field ORDER is pinned. Reordering two `uint256` fields is invisible to
  every other check in the suite.
- A fake KMS backed by a real local key drives `_kms_sign → low-S → _recover_v`, and
  the assembled 65 bytes are recovered — the same `ecrecover` `_verifySignatures`
  performs. Parametrised over high-S, which `eth_keys` never produces and which the
  real KMS does; OZ's `ECDSA.recover` rejects a high-S signature outright, so that
  branch was previously untested and load-bearing.
- A key that does not match the derived address raises **before** broadcast.

Still not proven, and not provable off-chain: **that the address we sign with is one
the oracle authorizes.** That is session 14 F2 and it needs `preflight --live` with the
production key.

### Decision taken — kms_signer now carries ONE schema (the protocol lead, 2026-08-17)

- [x] **Deleted the two dead signing paths.** `sign_forecast_update` and
      `sign_risk_rate_update`, their three typehashes and four digest builders — 599 →
      364 lines. Only `sign_risk_premium_update` is reachable from this lambda.

      The reason to hesitate turned out not to exist. The file header said "keep in sync
      with the main oracle's copy", so the risk was breaking a sibling. That copy is
      `packages/lambdas/deprecated/pricing_oracle/` — **retired 2026-07-01 by #930
      ("retire pricing_oracle subsystem"), referenced by no workflow** — and the two
      files had diverged long before that (the victory copy alone gained `observedAt`,
      the dual-sided typehash, and `sign_risk_premium_update`). The instruction was
      already being ignored; it protected nothing.

      What it removed matters more than the line count.
      `sign_forecast_update(observed_at=None)` signed the **pre-L-11 schema, with no
      attested observation time** — the audit finding that schema exists to close. It
      was unreachable, but it was one argument away, in the one file whose entire job is
      producing signatures. Unreachable is not absent.

      `test_observed_at_digest.py` lost its ForecastUpdate half and now states plainly
      what it does and does not prove (it is the self-consistency check; the
      contract-source pin lives in `test_signing_against_contract.py`).

`output/archive.py` reviewed, no findings. Best-effort, never raises, never gates the
post path; environment-scoped keys stop dev dry runs polluting the prod trail.

## Blocking — deployment

- [ ] Deploy the supply baseRate stack (`IndexBaseRateV1` over `liquidityIndex`, 12h TWAR,
      bumped + raw pair).
- [ ] Set `ORACLE_*` and `BASE_RATE_ORACLE_*` for all three markets.
- [ ] Flip `active: true` on the three launch rows in `config.json`.
- [ ] End-to-end settlement test on mainnet **before** flipping active.
- [ ] `SWAP_CORE_MAINNET` + Kairos market IDs per (side, tenor) — **blocking**, since the
      gate ships enabled. They are minted at market creation, so this cannot be done early.

## Findings from the review, slotted to sessions

Ordered by severity.

- [x] **Session 5 — the offer premium is NON-MONOTONE IN TENOR above the kink. FIXED.** At u=0.94
      the borrow `up` runs 0.50% (1d) → 1.75% (30d) → **3.50% (60d)** → **2.82% (90d)**. A
      90-day swap is cheaper than a 60-day one. It traces entirely to the governance wedge,
      which is fitted independently per tenor: `regime_pos` at `[+20,+50)` is
      0.000 / 1.825% / **3.492%** / **2.817%** for 1/30/60/90d, from cells with n_eff ≈ 19.
      That is estimation noise, not term structure.

      **Precedent for the fix already exists in the model:** a monotonicity prior is applied
      across UTILIZATION for exactly this reason ("a censored single-episode cell cannot
      erase neighbours' risk"). The same argument applies across TENOR and is not applied.
      **Fixed** by `_monotone_regime_in_tenor`, a running max across tenors applied at LOAD
      time so the JSON stays pure data — every prior in this model lives in code, not in the
      artifact. Deliberately NOT applied to the μ quantiles: those are SUPPOSED to fall with
      tenor (window-mean dilution), which is exactly why 180d/365d carry an explicit markup.
      Effect at u=0.94: `up` goes 0.50 / 1.75 / 3.50 / **3.50** / 4.50 / 5.50 across the six
      tenors — non-decreasing, and it can only ever widen a quote.

- [ ] **Session 5 — at 1d above the kink the offer is nothing but the floor.**
      *(Largely defused by the launch tenor scope above — if 1d does not ship on Aave, this
      stops being a launch question and becomes a prerequisite for ever adding it.)*
      `regime_pos`
      at 1d is 0.00000 in every above-kink bucket, and the μ engine is sign-gated to zero
      there (the empirical band predicts reversion, and the model refuses to bet on it), so
      `up` = FLOOR_PREMIUM = 50bp at every state above U*. The bid at the same states is
      2.7%–10.2%. Compute the 1d break-even before deciding whether that is acceptable;
      note assumption 3 (1d launches) rests on this.

- [ ] **Session 5 — at 365d most of the quoted spread is the hand-set cushion.** At u=0.90
      the 90d spread is 2.21%; the 365d spread is 6.21%, of which **4.00pp is the
      `_DEFAULT_TENOR_MARKUP_APY` cushion** (+200bp per side). Roughly two thirds of the
      number is a judgement call. Defensible and honestly labelled in the docstring —
      realized dispersion supports NO positive markup, because window-mean dilution makes
      the fair long-tenor premium FALL with tenor — but it must be a stated decision at
      launch, not a detail. Ratify the size with the founders.

- [ ] **Session 8 — Aave has NO thin-data markup; Morpho does. Decide whether to add one.**
      Morpho widens the anchor-drift half-width by `1 + K_CONS/√(indep + 0.5)` with
      `K_CONS = 0.5`, where `indep = span_days // tenor_days` is the count of
      NON-OVERLAPPING windows — the only independence measure that needs no arbitrary
      definition. It pads most where independence is worst and auto-tightens as live data
      accumulates, which is why it is one knob rather than a table of hand-set cushions.
      **Aave carries no equivalent at all.** Measured effect on Morpho's posted offer
      (`pf_p95`, in units of `tgt_cc`): 1d +0.00, 30d +2.5%, 60d +6.3%, 90d +11.5%,
      180d +17.1%, 365d +27.6% — at `tgt_cc = 4.13%` that is ~48bp at 90d and ~114bp at
      365d. Note the headline factor (×1.032 … ×1.707) multiplies only the ANCHOR
      half-width, which is then combined in quadrature with `path_response`, so the
      posted effect is much smaller than the factor reads.

      Why it is a decision and not a fix: Aave's independence is just as thin (~14
      non-overlapping 90d windows in 3.5 years), so the *statistical* case is the same on
      both feeds. It is deferred because it is a PRICING call in the same family as the
      200bp cushion above, and the two should be ratified together — adopting both
      independently would double-charge the same ignorance.

      **Rider — `n_min` belongs to this decision, not to the port.** The gate is raw
      `n >= 30`; today it fires on NOTHING (smallest populated cell is n=60), and it
      cannot catch the real failure — 90d `>+50` has n=126 with **one** episode. Repointing
      it at episode count WOULD fire and WOULD move numbers (thin cells zeroed → runtime
      interpolates from neighbours). So: leave `n_min` exactly as-is through the port, and
      decide "gate on episodes?" together with the markup. Do not treat it as cleanup.

- [x] **Session 5 — flat extrapolation starts EARLIER than the bucket labels suggest.**
      Interpolation anchors sit at each bucket's empirical `x_norm_mean`, not its midpoint,
      and the gate is raw `n >= 30` (n_eff is not consulted). At 90d the populated anchors
      span x ∈ [-0.5932, +0.2546], i.e. **u ∈ [37.4%, 94.0%]** — everything above 94.0%
      utilization is one flat cell (`[+20,+50)`, n_eff = 19), not above 96% as the labels
      imply. Recorded, no fix: the break-even check shows the offer side is still fully
      covered up there because the baseRate underneath it climbs at 1.25/unit.

- [x] **Session 5 — a governance rate change opens a 12h window where the base rate is
      knowably wrong, and nothing charges for it. FIXED.** Aave's baseRate oracle is a 12h TWAR of
      realized index growth, so after an IRM change the live rate steps but the quote takes
      12h to arrive. Two consequences inside that window:

      - **The premium prices off the wrong state.** `twar_implied_util` inverts the baseRate
        through the IRM curve read at the CURRENT block — i.e. the NEW curve — while the
        baseRate is still a blend of old-curve and new-curve rates. After a hike the implied
        utilization comes out too LOW, so the premium comes out too SMALL. After a cut,
        the reverse. For up to 12h.
      - **Entry is stale.** A swap opened in the window locks a fixed rate below the new
        level while its floating leg accrues at the new level for the whole term.

      Nothing covers it. The regime add-on prices the expected cost of a curve change to an
      ALREADY-OPEN swap, not the entry-timing edge. The A5 floor covers the ordinary
      spot-vs-TWAR gap (p95 ≈ 40bp), which a step change can exceed by a lot. The
      IRM-change alert detects it — and the code says plainly that detection is not
      compensation.

      Worse than generic TWAR lag because **the trigger is public and scheduled.** Aave
      governance execution times are known in advance, so this is a free, announced,
      repeatable edge — no capital at risk, unlike every lever in the settlement-gate
      analysis, which prices someone PAYING to move utilization. This is someone TIMING an
      event they did not have to cause.

      **The damage is NOT diluted by tenor.** The 12h is the window of OPPORTUNITY — how
      long someone can enter at the wrong price — not the duration of the error. `swapRate`
      is locked at entry for the whole term, so a 50bp-stale baseRate is 50bp wrong for all
      90 days, not for 12 hours.

      Decision (the protocol lead): must be handled before launch. **Two separate defects, both need
      fixing — the first does not cover the second:**

      1. **Wrong WIDTH — the implied state.** Fix by BLENDING the two curves, not by using
         the entry-time one. At `s` hours after the change the 12h average covers `12−s`
         hours of old curve and `s` of new, so invert
         `avg = (1−w)·r_old(u) + w·r_new(u)`, `w = s/12h`. Monotone in `u`, so a 1-D root
         find. (Earlier note ranked this third and preferred the entry-time curve — wrong:
         that is correct only at `s=0`.) The math is cheap; the work is getting `s`, which
         needs better-than-cadence resolution — read the change event rather than diffing
         ticks.
      2. **Wrong LEVEL — the baseRate itself.** We cannot fix this: the contract reads the
         oracle. The premium is the only lever, so the level error must be ADDED to the
         premium. It is ONE-SIDED and the side follows the direction:
         - after a HIKE the baseRate is stale-low → BUY_FIXED buyers lock a cheap fixed
           rate against a floating leg that already repriced → widen `up`.
         - after a CUT the baseRate is stale-high → BUY_FLOATING buyers receive too much →
           widen `lo`.
         The opposite side is already conservative in each case; do not widen it.

      Size the widening off the **actual observed parameter step**, which we can read — NOT
      off the Risk Steward bound. The bound is only for a-priori worst-case sizing and for
      bounding what could happen next.

      **Shipped.** `models/irm_transition.py` holds both halves; `tests/test_irm_transition.py`
      (74 cases) pins them.
      - `util_from_blended_rate` inverts `(1-w)·r_old(u) + w·r_new(u)` exactly — both curves
        are piecewise-linear and increasing, so the blend is too, with breakpoints only at the
        two kinks. Closed form, no search. A test pins that the entry-time curve alone is
        materially wrong at w=0.5, which is why we blend.
      - `transition_widening` returns `(add_up, add_lo)`; exactly one is non-zero. It equals
        `(1-w)·Δ` by construction, so it decays to zero as the window absorbs the change —
        not a tuned number. A test pins `baseRate + widening == the live rate`.
      - Supply is scaled through its own map (`·u·(1-RF)`), never a copy of borrow.
      - Detection is a **binary search on the IRM getters**, not an event scan: Aave has moved
        the rate parameters between contracts and emitters across v3.0/3.1/3.2 and the Risk
        Steward is a third writer, so there is no single stable event ABI. Two reads per
        ordinary tick (the window's ends), ~log2(window) more only when they disagree.
        Curve identity ignores the strategy ADDRESS — Aave has redeployed the contract without
        changing the numbers, and a repointing that moves no rate needs no handling.
      - `w` is measured in blocks (post-merge slots are 12s apart bar the occasional miss:
        ~1% over 12h, and `w` only scales an already-decaying correction).
      - Detection FAILS OPEN and logs loudly. Losing it means pricing as the lambda did
        before this existed — the pre-fix behaviour, not a new risk. **Note this needs
        archive access for the window start: in `RPC_QUORUM_MODE=off` the public-RPC ladder
        cannot serve a 12h lookback, so the correction silently does not apply there.**

      **Extended to the reserve factor.** Detection compares the full rate state — IRM
      curve AND reserve factor — via `find_rate_change_block`/`rate_state_at`, because RF
      lives in the reserve configuration, not the strategy, and a curve comparison alone is
      blind to it. The transition carries `old_rf`/`new_rf` and the supply widening uses
      each end's own value; borrow stays at zero for an RF-only change, correctly. Note the
      direction inverts: an RF HIKE cuts the supply rate, so the published supply TWAR is
      stale-HIGH and it is the BID that widens.

      **Session 6 closed the supply half of the WIDTH fix.** Session 5 shipped the blended
      inversion for borrow only, and left supply falling back to the live curve — the level
      correction applied to both sides, but the state did not. Measured cost of that gap on a
      slope1 0.040→0.055 hike, at the moment of the change (decaying to ~0 over the window):

      | state | implied-u error | offer | bid |
      |---|---|---|---|
      | u=0.88 | −12.9pp | +83bp (over) | +39bp (**exposed**) |
      | u=0.94 | −1.1pp | −76bp (**exposed**) | +127bp (**exposed**) |
      | u=0.97 | −1.1pp | ~0 | +131bp (**exposed**) |

      Note the inversion: below the kink the state error is huge but the anchor absorbs most
      of it; above the kink the state error is tiny and the quote error is largest, because
      the slope is 28.8× steeper. Worst case ≈ **200bp of spread** at u=0.94.

      **Fixed, and closed-form after all.** The blend was assumed to need a numerical inverse
      because supply is quadratic where borrow is linear. It does not: on any segment between
      the two kinks each curve is one affine piece, so the blend of their supply images
      collapses to `A·u + B·u²` with `B > 0` always — one positive root, no search, no
      tolerance. `util_from_blended_supply_rate` carries each end's own reserve factor, so an
      RF change inside the window inverts correctly too. Verified exact to 3.3e-16 across 21k
      states including a moving kink; the quote error above is now 0.00bp at every state.
      `util_from_cc` routes both sides through their own blend, so the two engines cannot
      disagree about the state again.

      **Both halves are now closed on both sides, for every parameter governance can move.**
      Verified as a matrix — r0, r1 (both directions), r2, U* (both directions), RF alone
      (both directions), and multi-parameter changes — × 8 utilizations × 5 values of `w` ×
      2 sides. WIDTH: every published average inverts back to the state that produced it,
      worst error 3.3e-14pp. LEVEL: `published + widening == the live rate` exactly, worst
      error 2.8e-17, and exactly one side is widened in every case. Pinned in
      `test_irm_transition.py` rather than left as a throwaway script.

      One behaviour worth knowing: **the two sides can widen OPPOSITE sides in the same
      tick.** A slope hike raises borrow while a simultaneous RF hike cuts supply, so borrow
      widens its offer and supply widens its bid. The correction is computed per side, so
      this is handled — but a shared sign would have been wrong on one of them.

      Still open: the Risk Steward's on-chain percentage bounds are unread. They do not
      change any premium — the correction uses the actual step — but they would bound the
      worst case and belong in the launch-qualification numbers.

- [ ] **Session 8 — `r0` and the reserve factor charge ~0 because they have never moved.**
      The regime add-on is calibrated as `mean(wedge) = P(event) · E[wedge | event]` over the
      historical panel. On Aave USDC, `r0` has no events on record, so it charges
      approximately nothing by construction. The reserve factor is not in the wedge at all —
      the calibration reads IRM parameters only (base rate, slopes, kink), so a reserve-factor
      change, which moves the SUPPLY rate and not the borrow rate, is unpriced on the side it
      actually affects.

      Not a calibration bug: with zero observations the actuarially fair charge from this
      method IS zero. The open question is whether "never happened" should mean "charges
      nothing" for a parameter governance can change at will.

      Decision (the protocol lead): **revisit deliberately, later.** Do not paper over it with an
      arbitrary markup in the meantime. Note it interacts with the governance-timing item
      above — same class of risk, different exposure (holding a swap vs opening one).

      **Update — the two are NOT the same situation, and only one was a code gap.**
      - `r0` is fully WIRED: it is carried through both the realized and the entry-priced
        path in `compute_regime_premium`. It charges ~0 because Aave left it at 0 across all
        34 regimes — a MEASURED low frequency. A future r0 move plus a recalibration
        populates it automatically, no code change. Pinned by
        `test_r0_is_carried_so_a_future_change_would_populate_the_wedge`.
      - `RF` was NOT wired at any level: absent from the panel, absent from the wedge, and
        the supply block was not even produced by `calibrate_mu`. Recalibration would never
        have populated it. **Now fixed in code** (see the supply-wedge item) and blocked only
        on the RF timeline. Still open on the FIX side is the question the protocol lead reserved: what
        a never-observed but governance-settable parameter *should* charge.

- [x] **Session 1 — the lambda reads ONE baseRate; the contract quotes TWO. FIXED.** On a
      `Cumulative` market pair `createMarket` takes a base-rate oracle **per side** and
      enforces they differ (E613/E614): BUY_FIXED must attest `isCompoundedTenorQuote()==true`
      (the bumped `(e^(r·T/YEAR)−1)·YEAR/T` quote), BUY_FLOATING must attest `false` (the raw,
      un-bumped `realizedTwar()`, deliberately the lower bound so the pool never owes a fixed
      leg the index cannot cover). `deploy/dev/24_deploy_aave_uow_markets.ts` deploys exactly
      that: `UpgradableTenorRateOracle_aave_<term>_fixed` → `IndexBaseRateV1`, `…_floating` →
      `RawIndexBaseRateV1`. Same split on Morpho (`RawMorphoBaseRateV1`).

      The lambda has **one** address per market key — `BASE_RATE_ORACLE_<KEY>` — and composes
      **both** premiums against it (`config.py:326`, `models/risk_premium.py:683-686`). Nothing
      in the lambda mentions the raw quote, and nothing probes `isCompoundedTenorQuote()` on
      the address it was handed.

      Consequences, assuming the bumped parent is the one configured:

      - **`up` is exactly right.** BUY_FIXED reads the same bumped quote, so
        `baseRate + up = bump(base_cc + up_cc)` — the intended offer, exactly.
      - **`lo` is composed in the wrong basis.** Posted
        `lo = bump(base_cc) − bump(base_cc − lo_cc)`, but on-chain the floating buyer receives
        `raw − lo` and `raw = base_cc` charged linearly. A bumped-basis delta subtracted from a
        raw quote has no interpretation. The bid lands **too low** by `posted_lo − lo_cc`:

        | base_cc | lo_cc | 1d | 30d | 60d | 90d | 180d | 365d |
        |---|---|---|---|---|---|---|---|
        | 2% | 50bp | 0.0 | 0.1 | 0.1 | 0.2 | 0.4 | 0.9 |
        | 5% | 50bp | 0.0 | 0.2 | 0.4 | 0.6 | 1.2 | 2.4 |
        | 15% | 200bp | 0.1 | 2.3 | 4.7 | 7.0 | 14.3 | 30.1 |
        | 50% | 200bp | 0.3 | 8.2 | 16.8 | 25.7 | 54.7 | 126.5 |

        (bp. Conservative in direction — the pool pays less — but uncontrolled, undocumented,
        and growing with rate level and tenor.)
      - **Point it at the raw address instead and the error moves to `up`, an order of
        magnitude larger**, because the whole bumped-vs-raw gap enters: 12.7bp at 5%/365d,
        118bp at 15%, **1487bp at 50%**. One env var, no validation, silently wrong at every
        tenor at once.

      **Fix shipped.** No config change was needed after all: both slots derive from ONE
      shared observation ring (E615), so `raw(T) == inv_bump(bumped(T))` exactly and the
      floating quote is recoverable from the fixed one by inversion. What was needed is the
      BASIS, and that is now read rather than assumed:

      - `data/tenor_oracle.py` returns a `BaseQuote(by_tenor, compounded)` and batches
        `isCompoundedTenorQuote()` with `getRates()` — same block, and an oracle that cannot
        attest takes the rates down with it rather than leaving the shape to a guess.
      - `models/risk_premium.py` grows `compose_up` / `compose_lo`. `up` carries the bump only
        when the fixed slot is bumped; `lo` is the plain CC delta always, because BUY_FLOATING
        reads the raw twin under every convention. `compose_lo` takes no baseRate at all — a
        signature that cannot be called wrongly.
      - `compose_up` RAISES when handed a baseRate without its basis. `twar_implied_util`
        takes the flag too (it was inverting the quote unconditionally).
      - Morpho composes the same way: one conversion on the offer, none on the bid.

      Effect on posted numbers: every `up` byte-identical; `lo` falls by 0.4–1.5bp on the Aave
      supply goldens and 0.08bp→7.0bp across 1d→365d on Morpho. Three goldens re-baselined
      with the reason in the docstring. New `tests/test_base_quote_basis.py` (292 cases)
      recomposes each posted premium the way the contract will, across six rate levels, and
      pins the size of the bug it prevents.

      Residual, now in the deployment checks: `RawIndexBaseRateV1.getRates` is **tenor-flat**
      (`realizedTwar()` at every tenor), so a Cumulative market configured with the RAW address
      would read both premiums as raw and short the fixed side the whole bump. Undetectable
      from the lambda alone — closed by diffing the env var against
      `markets(<fixedMarketId>).baseSwapRateOracle`.

Found in session 0. Ordered by severity.

- [x] **Session 7 — Morpho never got the Jensen fix (TWAR-implied state). FIXED.**

      **Sized first.** On windows built to have the SAME mean utilization as a steady
      0.904 pool, the sampled mean understates the state by **1.2–3.9pp**, worth up to
      **263bp on the 90d offer** — always in the underpricing direction, and the shape is
      free to construct with ordinary borrow/repay. Larger than the Aave version, because
      Morpho's kink is **36×** in utilization space against Aave's 28.8× (the `err`-space
      ratio is only 4×, but `err` is normalised by 0.10 above target and 0.90 below — an
      extra 9× that is easy to miss).

      **Shipped.** `implied_util` in `adapters/morpho/adapter.py`: undo the blend, the
      curve, and the scale. `_pricing_util` raises rather than falling back — same rule as
      Aave, for the same reason (both triggers are attacker-causable).

      Three things that turned out cheaper than the session-4 notes assumed:

      - **Every tenor is invertible and they cross-check each other.** All six quotes encode
        one spot rate, so undoing each tenor's own blend gives six estimates of the same
        number. Undoing the blend divides by `w(T)`, so a reading error is amplified 1.1× at
        1d but 50× at 365d — inverse-variance weights (∝ `w²`) put ~92% on 1d while keeping
        the other five as a health check. The check runs in PUBLISHED space (rebuild each
        quote from the recovered spot, compare) because a threshold on recovered spots would
        be dominated by 365d's amplification and fire constantly.
      - **The clamp does not bind on clean data.** `ccBlend` is clamped to `target·[1/C, C]`,
        which looked like it would make the inversion ill-posed — but the blend is a weighted
        average of `rate_cc` and `tgt_cc`, both already inside those bounds, so it can only
        saturate if the realized spot leaves today's IRM range. A clamped tenor is skipped
        (it encodes no recoverable spot); all-clamped refuses.
      - **The moving anchor needs no extra RPC calls.** `rateAtTarget` ratchets continuously
        under `d(ln R)/dt = λ·err`, so dividing by today's anchor assumes it stood still — it
        does not: 0.73pp low at a sustained err of +0.9, ~94bp on the 90d offer. Reading
        backwards under that law gives `mean(R)/R_now = (1 − e^−x)/x` with `x = λ·err·W`, the
        SAME shape as `_w`, solved by one fixed point (it contracts hard — the factor spans
        only [0.93, 1.07]). Takes 0.73pp → 0.003pp. The session-4 note proposed reading
        `rateAtTarget` at both window ends instead; measured, that buys **0.02pp** — both
        methods use the identical formula and differ only in whether `err` is assumed or
        measured, and both leave the same `mean(R·f) ≠ mean(R)·mean(f)` covariance residual.
        The two-call upgrade is a one-line swap if it is ever wanted.

      Pleasing cross-check: that anchor-average formula is the same one the cc_v3
      calibration already used for its persistence center (`units.persistence` in the μ
      table). Two independent derivations, one expression.

      `tests/test_morpho_implied_state.py` (43 cases) pins the round trip through a real
      moving-anchor path, both quote bases, anchor-scale invariance, that a shaped window
      reads above its own sampled mean AND that a flat one does not move, the tenor
      weighting, every refusal, and that the sampled mean cannot leak back into a quote.

      **Found while fixing it:** five fixtures in `test_morpho_quote.py` built bumped quotes
      via `_steady_base` but constructed `MorphoLiveState` positionally, leaving
      `base_compounded=False` — the fixture contradicted its own basis. Harmless until
      something inverted the quotes; corrected.

      ORIGINAL NOTE: `adapters/aave`
      calls `twar_implied_util`; Morpho has no such call and prices straight off
      `live.u_incept`, the 24h **sampled mean** utilization. So the defect fixed for Aave —
      averaging utilization and *then* bending the curve, when `mean(r(u)) != r(mean(u))` —
      is still live on Morpho, the market with the most-iterated pricing code. Holding a
      level for *part* of the window is a control a manipulator exercises deliberately.

      Morpho already reads its baseRate and simply never inverts it. The inverse is
      closed-form: `base_cc(T) = w(T)·rate_cc + (1-w(T))·tgt_cc`, so
      `rate_cc = (base_cc - (1-w)·tgt_cc)/w`, then `err = f^-1(rate_cc/tgt_cc)`, then `u`.
      Wrinkle: dividing by `w` amplifies error by `1/w`, and `w` is 93.5% at 1d, 24% at 30d,
      **2% at 365d** — so only the short tenors are usable, mirroring Aave's per-tenor
      agreement check. Measure the size of the gap on real history before deciding the shape.

      **Second wrinkle, Morpho-only: the anchor MOVES.** Aave's curve is fixed, so inverting
      it is clean. Morpho's rate is `rateAtTarget x f(err)` and `rateAtTarget` ratchets all
      window, so the 24h average is the mean of a *product* of two moving quantities — and
      dividing by today's anchor silently assumes it held still. The drift law is known and
      bounded (`d(ln rateAtTarget)/dt = 50*err per year`), giving over 24h: **0.58% at
      err=0.042 (live), 1.4% at 0.10, 4.9% at 0.35, 14.7% at 1.0**. Negligible at normal
      states, material exactly in the stressed ones where the premium matters most. Two cheap
      fixes: read `rateAtTarget` at both ends of the window (2 extra calls) and use the real
      path, or work in ratios so the drift largely cancels. Decide in session 7.

- [x] **Session 6 — remove the sampled-mean fallback (it is attacker-selectable). DONE.** There
      were two distinct fallbacks on the same trigger:
      - **A — composition.** baseRate unreadable ⇒ premium uses the standalone approximation
        instead of exact-CC composition. Genuinely sub-bp. **Kept.**
      - **B — state.** implied utilization unavailable ⇒ use the sampled mean. **Removed.**

      B landed on exactly the quantity the Jensen fix removed, and an attacker could *choose*
      it: make the oracle read fail, or push the per-tenor readings more than
      `TWAR_TENOR_AGREEMENT_CC` apart, and the premium dropped onto `mean(u)` while they had
      been holding utilization high for part of the window.

      **Shipped.** `_pricing_util` is now **oracle → index reconstruction → raise**, with no
      third route. Applies to Aave borrow AND supply (one code path, `side`-parameterised).
      Morpho is unaffected — it has no implied state at all yet, so there is no fallback there
      to remove (session 7).

      - `data.aave_live.realized_cc_from_indices` is deliberately NOT a weaker estimate: it
        applies `ln(index_new/index_old)·YEAR/elapsed`, the SAME expression `IndexBaseRateV1`
        uses, to the same index. It reads the source the oracle is a view over.
      - **Free.** `getReserveData` already returns both cumulative indices and the walk
        already calls it at all 12 hourly blocks — `decode_u_incept` was discarding them. No
        new RPC calls, and in quorum mode the indices inherit the same byte-identical
        cross-provider verification as everything else in the batch.
      - **Elapsed time is the reserve's own `lastUpdateTimestamp`**, not a block count. Both
        ride the same response, so the measurement is self-consistent. Block counting would be
        ~0.5% short over 12h (missed slots), which is ~2.5bp of rate — enough to move implied
        utilization half a point below the kink, where the slope is 28.8× shallower.
      - Robust to Aave accruing `liquidityIndex` linearly and `variableBorrowIndex`
        compounded: the log-ratio is the realized growth rate of whichever index the oracle
        itself reads, so the two agree by construction.
      - Declines (⇒ skipped tick) on: <2 samples, no reserve update between the window ends,
        a non-increasing index, or a rate that will not invert onto the curve.
      - `util_from_cc` factored out of `twar_implied_util` so both routes to the state share
        one inverse and cannot disagree about how a rate becomes a utilization.

      Accepted cost (the protocol lead): if the oracle stays down past `maxAgeSec` AND the indices cannot
      be read, the premium goes stale and trading blocks. Safe-but-unavailable beats
      mispriced-but-available for an input this manipulation-sensitive.

      `tests/test_index_reconstruction.py` (29 cases) pins the contract-formula identity, the
      round trip back to the state, that elapsed time is NOT the block gap, that the two sides
      read different index fields, and each refusal path. `tests/helpers.py` builds index
      samples from real index arithmetic for the tests that need *some* state but are about
      something else.

- [ ] **Session 4 — keep Morpho's per-block utilization samples.** It reads 24 hourly
      snapshots, averages them, and discards the readings; Aave keeps them. A Morpho run's
      forensic record therefore has no raw data to reconstruct from. The readings already
      exist in `decode_u_incept` — it is a few lines to return them.

- [ ] **Session 4 — decide what the Aave utilization walk is FOR.** Once fallback B is gone
      it is no longer a pricing input. But it is not dead weight either: the gap the code
      already logs each tick — *"TWAR-implied u vs sampled u, X pp apart"* — **is the Jensen
      gap**, and the Jensen gap is precisely the fingerprint of holding a level for part of
      the window. A steady pool shows a small gap; a shaped one shows a large gap. So the
      sampled mean acquires a second life as a **manipulation-shape detector**, arguably
      worth more than its original job.

      Three options: keep the full walk and pay for it (~24 calls x 2 quorum providers x 2
      sides per tick, all archive tier); drop to a single anchor read (the gate's pool size)
      and lose the detector; or thin it to ~4 samples, enough to spot a shaped window. Lean
      toward thinning, but decide after checking whether the gap behaves as a signal on real
      history. (Morpho's walk cannot shrink at all until Morpho gets implied state — there it
      still *is* the pricing input.)

- [ ] **NON-BLOCKING — share one pool snapshot between Aave borrow and supply.** Same pool,
      but each side runs its own walk and pins its own anchor block (separate orchestrator
      runs, separate quorum readers). Pricing is correctly independent — each side infers its
      state from its own baseRate, which is the design — so this is efficiency plus letting
      the settlement gate's cost model describe a single block. Not cheap: the two sides
      would have to share a quorum reader, which changes the adapter seam. Downgraded from
      blocking after session 0.

- [x] **Session 13 — decouple alerts from the post decision. DONE 2026-08-17.**
      `orchestrator._page_new_alerts` pages on EVERY tick, deduplicated on
      (market, kind, message) in a module-level set — so a persistent condition pages once
      per warm container and a changed one always gets through. No external state needed:
      a cold start re-pages, which is the right failure direction. The coupling was never
      pinned by a test, which is why it stayed wrong and green; four tests now cover it
      (paged on a skip tick, deduped, re-paged on change, and a paging failure never fails
      the tick).

## Non-blocking but wanted

- [ ] **Rename to v1.** Kill the `cc_v3` / `cc_v4` iteration names on the μ tables and the
      pricing model — pre-launch iteration is acceptable, the names are not. Does **not**
      touch "baseRate v1.1", which is a separate, post-launch thing (assumption 6).
- [ ] Refactor and comment cleanup where it isn't clean. **Session 16.** Collected so far —
      note the whole cleanup must come AFTER the golden, because deleting is only safe once
      something proves behaviour did not change:
      - [ ] **`LAMBDA_IRM` and `f_curve` are defined twice** — in `adapters/morpho/persistence.py`
            (`LAMBDA_IRM`, `f_curve`) and again in `adapters/morpho/adapter.py` (`LAMBDA_IRM`,
            `_f_curve`). Two sources of truth for a Morpho protocol constant is exactly what
            drifts silently. One should import the other.
      - [ ] **`scripts/replay_u_incept.py` is STALE and would mislead.** It reconstructs
            `u_incept` as the 12h SAMPLED MEAN, which since session 6 is no longer how anything
            prices — the pricing state is the implied one. A postmortem tool that reports a
            quantity production stopped using is worse than no tool. Either update it to the
            implied path or delete it.
      - [ ] **`pfr_p95`** — dead field in the Morpho table (cc_v4 does not read it); drops at
            the next recalibration.
      - [ ] Confirm `scripts/enumerate_premiums.py` still reflects the shipped engine.
- [ ] **Test triage.** Prune point regression tests once the scenario suite is proven —
      not before; the old suite is what stops silent behaviour changes during refactor.
      Unit of triage is the distinct test FUNCTION: **413** across 26 files (the 927 figure is
      parametrised cases — 292 of them are 8 functions in `test_base_quote_basis.py`). The
      Aave-engine cluster is ~95 functions across 8 files. **Mark keep / redundant /
      encodes-an-assumption-we-are-changing; delete only at the end.**
- [ ] `REVIEW.md` → presentation for the founders.
- [ ] Monitoring review: are these the right alerts, paging the right people.

## Deployment state — out of scope (assumption 2)

Base runs for testing. What is or is not currently live is not a review concern, and the
review does not gate on it. Noted only so it is not rediscovered as a surprise: A4 in #1096
is a fix Base would benefit from today (a single reachable RPC provider can otherwise steer
the post-gate and clamp decisions), and it lands whenever the launch PR does.
