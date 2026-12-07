# Rate conventions — where a rate changes representation

> Session 1 output. Every point in the lambda (and the contract boundary) where a rate
> changes units or basis. A convention error is the one class of bug that is wrong at all
> 36 numbers simultaneously, so nothing looks anomalous relative to anything else.

## The four representations

| name | meaning | where it lives |
|---|---|---|
| **CC** | continuously-compounded per-year rate, `r` such that index grows `e^(r·t)` | the whole pricing model; `rateAtTarget`; `realizedTwar()` |
| **charged basis** | what SwapCore multiplies by `notional·T/YEAR` | posted premiums; `getRates()` on the **bumped** oracle |
| **raw basis** | CC, charged *linearly* — the un-bumped lower bound | `RawIndexBaseRateV1` / `RawMorphoBaseRateV1`; BUY_FLOATING's base |
| **fixed-point** | WAD (1e18) or RAY (1e27) integers | all chain reads and the posted tx |

`bump(cc, T) = (e^(cc·t) − 1)/t`, `t = T/365`. Convex and increasing, so
`bump(cc,T) ≥ cc` with equality only at `T→0`. That gap is the whole story below.

## Inventory

| # | site | in | out | direction tested? |
|---|---|---|---|---|
| 1 | `data/aave_live.py:193` | RAY ints (`u_kink`, `slope1/2`, `r0`) | float CC APR | — |
| 2 | `data/morpho_live.py:103` | per-sec WAD `rateAtTarget` | CC per-year (`·YEAR/WAD`) | `test_morpho_quote.py:208` |
| 3 | `data/tenor_oracle.py` `read_base_rates` | `getRates()` WAD + `isCompoundedTenorQuote()` | `BaseQuote(by_tenor, compounded)` | `test_base_quote_basis.py` |
| 4 | `models/risk_premium.py:139` `_cc_to_rate` | CC | charged basis | `test_risk_premium_invariants.py:58` mirrors `_applyTenorBump` |
| 5 | `models/risk_premium.py:146` `_rate_to_cc` | charged basis | CC | exact inverse of 4; round-trip covered |
| 6 | `models/risk_premium.py` `compose_up`/`compose_lo` | `base_rate` + basis flag + CC sums | posted `up` (bumped basis) / `lo` (raw) | `test_base_quote_basis.py` — recomposed both directions, 6 rate levels |
| 7 | `models/risk_premium.py:631-638` (fallback) | CC channel sum | `expm1(sum)`, year-APY | `test_cc_composition.py` |
| 8 | `adapters/morpho/adapter.py:167/174` | CC ↔ charged basis | same pair as 4/5 | `test_morpho_quote.py` |
| 9 | `adapters/morpho/persistence.py:53` | CC anchor + drift | CC time-average | `test_morpho_quote.py:409` |
| 10 | `models/settlement_gate.py` `RateModel` | CC (Morpho) / APR (Aave) | cost & carry in token units | `test_settlement_wiring.py:632` |
| 11 | `output/poster.py:275` `_to_wad` | decimal APY float | int256 WAD | `test_rate_limit_clamp.py` |
| 12 | `output/poster.py:377` | stored WAD | decimal APY (read-back) | `test_poster_quorum.py` |
| 13 | contract `IndexBaseRateV1:378` `_applyTenorBump` | CC ring TWAR | charged basis (bumped) | Solidity tests |
| 14 | contract `RawIndexBaseRateV1:645` | CC ring TWAR | **passed through, tenor-flat** | Solidity tests |

## μ table units — checked, consistent

The μ cells (`mu_below_p95` etc.) are **utilization deltas**, not rates. They become rates
by `slope_below·μ_below + slope_above·μ_above` where `slope = r1/u_kink` (CC rate per unit
utilization). The `regime` term is added *after* the slopes and is calibrated in **rate
space** (`calibrate_aave.py:478` — "the rate-space regime wedge"), so the sum is
dimensionally consistent: CC rate.

Open for session 8: the regime wedge is rate-space, but is it CC or APY? It is added to a
CC quantity, so it must be CC. Confirm against the calibration source.

## Findings

**Session 1: the lambda read one baseRate; the contract quotes two.** Fixed — the basis is
now read (`isCompoundedTenorQuote()`, batched with the rates) instead of assumed, `up`
carries the bump only when its slot is bumped, and `lo` is the plain CC delta always
because BUY_FLOATING reads the raw twin under every convention. Full write-up, the
numbers, and the residual deployment check are in `TODO.md`.

The load-bearing identity: both slots share ONE observation ring (E615), so
`raw(T) == inv_bump(bumped(T))` exactly. That is why one address still suffices — the
lambda recovers the floating side's quote by inversion rather than reading it.

## Not yet done in session 1

- The CC-transfer claim (`adapters/morpho/adapter.py:13-17`: "CC is the space where the
  anchor-scaled μ-table transfers across rate levels exactly"). Currently an assertion in a
  docstring. Testable by re-pricing the same `err` at several `rateAtTarget` levels and
  checking the premium scales linearly in the anchor. → do before session 7.
- ~~The round-trip check as an executable test~~ — **done**: `tests/test_base_quote_basis.py`
  asserts `_rate_to_cc(_cc_to_rate(cc)) == cc` and recomposes each posted premium the way
  the contract will, over six rate levels × six tenors × three premium sizes. This is the
  first column the explainer should print.
