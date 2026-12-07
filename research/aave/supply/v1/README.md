# Aave USDC supply-rate model — v1

Research tree for the **supply-rate** swap market (mainnet Aave v3 USDC; Base is beta).
Architecture (settled 2026-07-24): **reuse the borrow μ table** (U-space quantiles are
side-agnostic) **∘ the supply map** `g(U; kink, s1, s2, R0, RF)`; above-kink bid
re-anchor transplanted with exact drift `g(u) − g(u_kink)`; regime wedge generalized to
the whole-map diff with R0 + RF carried in schema. No cap, no inventory terms —
symmetric standalone sided premiums, as for borrow.

## Gate results

**G1 — identity validation (`scripts/00_identity_validation.py`) — PASSED, ratified
2026-07-24.**

> `r_s = r_b(U)·U·(1−RF)` reproduces realized `liquidityIndex` settlement growth to
> within a +1bp APR historical bias (flash-premium era, ended 2025-07, precluded going
> forward by the adapter's `FLASHLOAN_PREMIUM_TO_PROTOCOL == 100%` guard) and
> tenor-window tails at the borrow-reconstruction noise floor (p95 < 5bp, |max| < 6bp
> at 90d; borrow control leg: +0.29bp full-period drift). Against a 50bp/side premium
> floor the residual is negligible: **μ-reuse ∘ supply map is ratified as the supply
> premium architecture.**

Side result: the borrow control leg independently validates the 34-regime IRM timeline.

**Window choice (`scripts/03_window_choice.py`) — 12h, pending ratification.**

`twarWindowSec` is immutable, so it is chosen explicitly rather than defaulted.
Method is borrow's (accuracy vs smoothness, not attack cost — per the G2 downgrade).

Each single metric is **monotone** in window length and therefore cannot select a
window on its own: staleness rises with W (0 → 88bp mean), churn falls (30 → 1 bp/h),
and forward-error RMSE falls (280 → 213bp at 90d). The decision-relevant composite —
**breach rate at fixed premium**, which captures both the variance benefit and the
staleness bias — is U-shaped with a clear interior minimum:

| window | 1h | 3h | 6h | **12h** | 24h | 48h | 72h | 168h |
|---|---|---|---|---|---|---|---|---|
| borrow Σ breach % (control) | 56.9 | 54.5 | 51.2 | **48.6** | 51.8 | 55.9 | 59.4 | 70.4 |
| supply Σ breach % | 44.6 | 42.2 | 38.9 | **36.1** | 39.2 | 43.6 | 46.9 | 56.2 |

The borrow row is the control: the metric **independently reproduces the shipped 12h**,
which validates it; it then selects **12h for supply** too. Premiums are
window-independent, so every difference is attributable to the base rate alone.
Recent-12-month stability check agrees (flatter, 6–12h region best at short tenors).

Operationally 12h also keeps the supply market on the same keeper cadence as borrow
(minSpacing = W → one poke per 12h; N=8 ring covers 7·W; maxLiveGapSecCap = 2·W).

Caveat: the supply table is full-history, so these breach levels are in-sample
(`02_backtest.py` holds the OOS evidence). The comparison across windows is fair —
identical premiums at every window.

**Re-validated against exact-CC composition (#1038 / bundle #1070) — conclusions hold.**

`premium.py` now mirrors the production composition post-#1038: rates add in CC, so
the posted premium is `bump(base_cc + prem_cc, T) − baseRate(T)` rather than
`expm1(channel sum)`. The above-kink re-anchor drift moves *inside* the CC sum
accordingly. Set `KAIROS_LAMBDA_PATH` to import the engine from an in-flight branch.

Effect on supply, at u≈0.875 / baseRate≈3.00%:

| tenor | 1d | 30d | 60d | 90d | 180d | 365d |
|---|---|---|---|---|---|---|
| Δ up (bp) | −0.23 | −0.20 | +0.11 | +0.36 | +1.30 | +3.24 |
| Δ lo (bp) | +0.00 | −0.14 | −0.12 | +0.06 | +0.72 | +2.07 |

≤0.4bp at every **calibrated** tenor (same order as #1038's Aave borrow figures);
material only at the prior-priced 180/365d. Sensitivity check at 90d/12h: a ±0.4bp
premium shift moves the breach total by ∓0.04pp (12.585% → 12.549%/12.640%), against
window separations of ~3pp. So **the 12h choice and the borrow-parity backtest result
are unaffected** — two orders of magnitude of margin.

One structural note for anyone redoing `03_window_choice.py` under exact-CC: the
premium now depends on the baseRate, which depends on the window, so premiums are no
longer window-independent and the "compute once, vary the window" shortcut is invalid.
It remains valid for the apy-approx path the table above was produced with.

RF provenance: on-chain sampled (`Pool.getConfiguration` bits 64–79) — one change ever,
0 → 1000bp at block 16497002 (2023-01-27, listing bootstrap); constant 10% since.
Inlined in the script until datakit carries an RF series.

## Next

Supply premium module (supply-map variant of `risk_premium.py` + generalized wedge in
`calibrate_mu.py`, on the `base_rate` fix in PR #1058) → supply backtest → TWAR window
choice (same accuracy-vs-smoothness method as borrow; immutable, blocks mainnet deploy)
→ decisions.md leaf at green-light (incl. RF-prior acceptance arithmetic).
