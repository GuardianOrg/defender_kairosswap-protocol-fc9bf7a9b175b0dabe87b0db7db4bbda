# Aave V3 · Mainnet · USDC — Model Methodology

> How this market's baseRate and risk premium are constructed and calibrated. The shared
> frame (goals, priority order, rate conventions, evaluation) lives in
> [shared/overview.md](../../../../shared/overview.md); this document is the construction.
> **Status: this is the deployed model** — code references are the source of truth
> (`IndexBaseRateV1.sol`, `pricing_oracle_victory/models/`).

## 1. baseRate — `IndexBaseRateV1` (on-chain, zero fitted parameters)

A trailing window on the borrow index, read on-chain per interaction:

    r        = ln(liveIdx / historicalIdx) · YEAR / twarWindowSec        (cc intensity, WAD)
    baseRate(T) = (e^(r·T/YEAR) − 1) · YEAR / T                          (MMY_τ per tenor)

- **Observations:** an N=8 ring buffer of `(timestamp, rayIndex)` snapshots of Aave's
  borrow index, advanced by permissionless `poke()` with a minimum spacing
  (`minSpacingSec · (N−1) ≥ twarWindowSec`, so the window always stays covered). The
  window's left anchor is interpolated between stored observations.
- **Validity guards:** read is invalid (rather than wrong) if the left anchor is more than
  `maxLiveGapSec` from the window boundary; a live index below the stored high-water mark
  beyond 1e-6 relative tolerance is rejected (reorg/rollback guard); the tenor-bump
  exponent is capped.
- **Why this shape:** the index is the settlement object, so a trailing index ratio is an
  unbiased, mechanism-exact estimate of the realized rate; the log-space rate plus the
  tenor bump lands each tenor in the contract's linear-rate convention (overview §5).
  Nothing is fitted, so there is nothing to calibrate or manipulate beyond the index
  itself — moving it requires moving real borrows against the whole pool for the whole
  window.

## 2. Risk premium — two-sided, from the IRM's own geometry

Computed off-chain for six tenors (1/30/60/90/180/365d) and posted to `RiskRateOracle`;
the deployed code is `models/risk_premium.py` (driven via `adapters/aave/`). Tenors up to
90d are calibrated; **180/365d are prior-priced** — anchored to the 90d μ cells plus an
additive markup (±100bp at 180d, ±200bp at 365d, env-overridable) applied after the
floor, since those cells have too few independent windows to calibrate.

**Inputs at pricing time:** `u_incept` = 12h backward hourly average of live utilization;
the live IRM parameters (`u_kink`, slopes `r1`, `r2`).

**State variable:** normalized distance to kink,

    x_norm = (u_incept − u_kink) / (1 − u_kink)   if u_incept ≥ u_kink
           = (u_incept − u_kink) / u_kink          otherwise            ∈ [−1, 1]

**Construction:** the IRM maps utilization moves to rate moves through two known slopes —
`s_below = r1/u_kink`, `s_above = r2/(1−u_kink)`. The calibrated μ table (§3) supplies
empirical quantiles of forward utilization movement per channel; the premium is the rate
consequence of adverse utilization quantiles, priced through the mechanism:

    up_apr = s_below·max(0, μ_below_p95) + s_above·max(0, μ_above_p95) + regime_pos
    lo_apr = s_below·max(0, −μ_below_p05) + s_above·max(0, −μ_above_p05) + regime_neg
    side_premium = max(e^apr − 1, FLOOR_PREMIUM)                        FLOOR = 50bp

with three conservatism structures on top: **sign gating** (each quantile contributes only
to the side it threatens — `max(0, ·)`), a **monotonicity prior** on the regime terms
(upside premium non-decreasing, downside non-increasing in utilization), and above the
kink the bid side re-anchors to the kink rate plus a mean-reversion drift `r2 · x_norm`
(a taker buying floating above the kink is betting on reversion the mechanism itself
predicts — the premium charges for it structurally, not statistically).

## 3. Calibration — the μ table

Deployed code `models/calibrate_mu.py`; the locked table ships with the lambda as
`models/mu_table.json`, stamped with a `content_hash` (sha256 over `{n_min, tenors,
buckets}`) so any drift is detectable.

- **What μ is:** per (bucket × tenor), empirical p05/p95 quantiles of the *forward
  utilization delta per IRM channel* — average forward utilization in the below-/above-kink
  band minus its inception value. Buckets: the 8-bucket `x_norm` scheme
  (edges ±0.05/0.20/0.50 plus a 0 edge). The deployed table (v2) carries the calibrated
  tenors 1/30/60/90d; 180/365d are prior-priced off the 90d cells (§2).
- **Episode weighting:** consecutive hourly inceptions share forward windows, so windows
  are clustered and each gets weight `max(1/R, 1/tenor_hours)` for a run of length R — a
  stress episode counts as ~`max(1, R/tenor_hours)` independent observations instead of R.
  Quantiles are weighted (Hazen).
- **Gating:** cells with fewer than `N_MIN = 30` raw windows produce no anchor; pricing
  interpolates between populated anchors and extrapolates flat.
- **Regime premium:** per-cell clipped mean of the IRM-drift wedge — realized rate per
  block under the *live* curve minus the rate the *entry* curve would have priced —
  charging for governance moving the curve mid-swap.
- **Data:** currently calibrated from the lab caches; migration to datakit `panel_1h`
  is planned per-consumer work. Re-running calibration on refreshed data requires diffing
  the emitted table against the deployed one before adoption.

## 4. From model to quote

    swapRate = baseRate(T) + utilizationFee + riskPremium        (all WAD, linear slot)

baseRate is read on-chain (tenor-bumped, §1); the two-sided premiums are posted per tenor
in WAD, pre-clamped into the oracle's rate-change/bound guardrails so a post never
reverts; the utilization fee is the contract's own capacity curve. One known convention
seam, documented and deliberate: premiums are posted as `e^apr − 1` (APY) for every tenor
rather than the tenor-exact MMY difference — a few bp, conservative (spread-widening),
to be revisited when the boundary conversion matters (overview §5).

## 5. Symbol glossary

| Symbol | Meaning | Units | Where set |
|--------|---------|-------|-----------|
| `r` | trailing cc rate from index ratio | WAD /yr | IndexBaseRateV1 |
| `twarWindowSec` | baseRate trailing window | sec | oracle constructor |
| `u_incept` | 12h backward-avg utilization at pricing | [0,1] | aave_live.py |
| `u_kink, r1, r2` | live IRM kink and slopes | fraction, cc APR | read from chain |
| `x_norm` | normalized distance to kink | [−1,1] | risk_premium.py |
| `s_below, s_above` | IRM channel slopes r1/u_kink, r2/(1−u_kink) | rate per util | risk_premium.py |
| `μ_{below,above}_{p05,p95}` | forward per-channel utilization-delta quantiles | util fraction | mu_table.json |
| `regime_pos/neg` | clipped mean IRM-drift wedge | cc APR | mu_table.json |
| `FLOOR_PREMIUM` | per-side minimum premium | 0.0050 APY | risk_premium.py |
| `N_MIN` | min raw windows per μ cell | 30 | calibrate_mu.py |
| `content_hash` | sha256 of table content | — | calibrate_mu.py |
