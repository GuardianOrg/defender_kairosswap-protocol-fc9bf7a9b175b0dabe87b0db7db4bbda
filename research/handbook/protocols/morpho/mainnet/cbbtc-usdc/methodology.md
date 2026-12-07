# Morpho · Mainnet · cbBTC/USDC — Model Methodology

> How this market's baseRate and risk premium are constructed and calibrated. The shared
> frame lives in [shared/overview.md](../../../../shared/overview.md); this document is
> the construction. Code is the source of truth: `MorphoBaseRateV1.sol`, the
> `pricing_oracle_victory` Morpho adapter, and the lab's calibration code (not in this repo).

## 1. baseRate — `MorphoBaseRateV1`

Blends a short trailing realized rate with the IRM's slow anchor, weighted by how much of
the tenor mean-reversion has time to act on:

    spot_idx    = (liveIdx / historicalIdx)^(YEAR/24h) − 1        24h trailing realized (APY)
    yr          = rateAtTarget · YEAR                             anchor as cc rate
    apyAtTarget = e^yr − 1                                        (wTaylorCompounded on-chain)
    w(T)        = (1 − e^(−λT)) / (λT)                            λ = 50/yr (Morpho's ADJUSTMENT_SPEED)
    blend(T)    = w(T)·spot_idx + (1 − w(T))·apyAtTarget
    apy(T)      = clamp(blend(T), e^(yr/C) − 1, e^(yr·C) − 1)     C = 4 (Morpho's CURVE_STEEPNESS)
    baseRate(T) = (e^(ln(1+apy(T))·T/YEAR) − 1) · YEAR / T        tenor bump → MMY_τ

- **Why `rateAtTarget` as the anchor:** it is an on-chain fact (one IRM view call) and the
  manipulation-resistant one — the instantaneous rate can be pushed ~4× within a block by
  spiking utilization, while `rateAtTarget` drifts at bounded speed, so moving it costs
  sustained capital over days.
- **Why the clamp is applied in rate space:** the IRM bounds the per-second rate to
  `rateAtTarget·[1/C, C]`; because `e^x − 1` is convex, scaling `apyAtTarget` linearly by C
  would understate the upper bound. Band in rate space, then convert.
- **Plumbing:** N=8 ring buffer over the market's borrow-index source, permissionless
  `poke()`, mandatory seed observation, staleness guard (`maxLiveGapSec`), cold-start
  guard (`rateAtTarget ≤ 0` → invalid read). λ and C are adopted verbatim from Morpho's
  `ConstantsLib` — no fitted parameters.

## 2. Risk premium — decomposed path model

Calibration code lives in the research lab (`panel.py` + `calibrate.py`; not in this
repo). The premium is built from an exact decomposition of the realized rate around the
IRM's own state:

    realized − rate(U_incept) = path_response + anchor_drift        (IRM identity, checked exactly)

- **path_response** — the rate impact of the utilization error `err` moving over the
  tenor with the anchor frozen at inception. The err→rate mapping is the known curve
  `f(err) = rate/apyAtTarget`, so this component is **bounded a priori** by the envelope
  `[1/C, C]`; only the err path itself is estimated empirically.
- **anchor_drift** — the rate impact of `apyAtTarget` itself migrating. Its instantaneous
  law is also known (`λ·err`), but where it lands over a whole tenor tracks
  equilibrium/macro rates — **unbounded a priori**, so this is the component that carries
  the prior padding (`anchor_factor`, §3).

State variable: `err_incept`, bucketed with the same 8-bucket scheme as Aave (edges
±0.05/0.20/0.50 plus a 0 edge, on normalized distance); tenors 1/30/60/90/180/365d.

## 3. Calibration

- **Inputs:** the canonical hourly panel — datakit `panel_1h` (RPC-sourced) carries every
  consumed column including `apyAtTarget`. The currently adopted table was calibrated from
  the lab's API cache (pre-datakit); it migrates to `panel_1h` at the first recalibration —
  the A/B showed band edges move ≤25% of band width, conservative direction. Re-running
  calibration on refreshed data requires diffing the emitted table against the adopted one
  (a data change is a calibration change).
- **Identity check first:** the decomposition is validated exactly (lhs == rhs per
  window) before any statistics are computed.
- **Quantiles:** episode-weighted empirical p05/p95 per (bucket × tenor), `N_MIN = 40`
  per cell.
- **Conservatism, data-driven:** the anchor-drift band is widened by
  `anchor_factor = 1 + K_CONS/√(indep + 0.5)`, `K_CONS = 0.5`, where `indep` =
  non-overlapping windows (span/tenor) — the true independent-draw count. One knob; pads
  most where independence is lowest (long tenors) and tightens automatically as history
  accumulates.
- **Output:** `mu_table_morpho_cbbtc_usdc.json` with a `content_hash`.

## 4. From model to quote

    swapRate = baseRate(T) + utilizationFee + riskPremium        (all WAD, linear slot)

baseRate is read on-chain (tenor-bumped, §1); the two-sided premiums are computed by the
lambda's Morpho adapter from the μ table and posted per tenor in WAD; the utilization fee
is the contract's own capacity curve. Posting conventions are identical to Aave's,
including the documented APY-into-linear-slot premium seam — which matters more on this
market (higher rates and premiums), so the tenor-exact boundary conversion is the first
convention item to revisit here (overview §5).

## 5. Symbol glossary

| Symbol | Meaning | Units | Where set |
|--------|---------|-------|-----------|
| `rateAtTarget` | IRM anchor: per-second rate at 90% utilization | WAD /sec | read from IRM |
| `yr` | anchor annualized (cc) | /yr | MorphoBaseRateV1 |
| `apyAtTarget` | e^yr − 1 | APY | derived (on-chain / panel_1h) |
| `spot_idx` | 24h trailing realized rate | APY | MorphoBaseRateV1 |
| `w(T)` | mean-reversion blend weight | [0,1] | MorphoBaseRateV1 |
| `λ` | ADJUSTMENT_SPEED | 50 /yr | Morpho ConstantsLib |
| `C` | CURVE_STEEPNESS (rate envelope ±) | 4 | Morpho ConstantsLib |
| `err` | utilization error vs 90% target | normalized | panel.py |
| `f(err)` | curve multiplier rate/apyAtTarget | [1/C, C] | panel.py |
| `path_response, anchor_drift` | decomposition components | cc APR | panel.py |
| `K_CONS` | conservatism knob | 0.5 | calibrate.py |
| `indep` | non-overlapping windows per tenor | count | calibrate.py |
| `N_MIN` | min windows per cell | 40 | calibrate.py |
| `Q_LO, Q_HI` | band quantiles | 0.05, 0.95 | calibrate.py |
