# Pricing Oracle: Research Paper Conformity Audit (v3)

**Audit Date:** 2026-03-12
**Previous Audit:** 2026-03-12 (v2: 42 FC + 19 MC = 61/70 = 87%)
**Paper:** "Kairos Case Study: Forecasting the 90-Day Time-Weighted Average Floating Rate"
**Codebase:** `packages/lambdas/pricing_oracle/`

## Rating Scale

- **FC** (Fully Conforming) — matches paper spec, no meaningful deviation
- **MC** (Mostly Conforming) — core concept implemented, minor deviations or not wired into handler
- **PC** (Partially Conforming) — key elements present but significant gaps
- **NI** (Not Implemented) — little to no implementation

---

## Section-by-Section Conformity

### 1. Foundations (Rate Mechanics, TWAR, Architecture)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| Aave `getReserveData()` -> variableBorrowRate | `data/archive_rpc.py:168` | **FC** | Reads `result[6]` (variableBorrowRate in RAY), converts via `_ray_to_wad()` |
| Morpho `borrowRateView()` -> annual WAD | `data/archive_rpc.py:271`, `handler.py:241-247` | **FC** | Reads instantaneous view; `morpho_irm.py` wired into handler — Morpho markets use `MorphoIRMParams` for adaptive IRM paths |
| Utilization computation (both protocols) | `data/archive_rpc.py:177,275` | **FC** | Aave: `totalVariableDebt / (totalAToken + totalVariableDebt)`. Morpho: `totalBorrow / totalSupply` |
| TWAR = mean(hourly rates over tenor) | `models/ensemble.py:36-50` | **FC** | `np.mean(paths_wad[:, :steps], axis=1)` — exact paper pseudocode |
| 6-stage pipeline architecture | `handler.py:178-311` | **FC** | Steps 1-6 labeled: ingest, preprocess, calibrate, regime, ensemble MC, validate+post |
| On-chain posting with retry/backoff | `output/poster.py:92-146` | **FC** | 3 retries, `BACKOFF_BASE**attempt` (2s, 4s), 20% gas buffer |

**Section: 6 FC — Fully Conforming**

---

### 2. Model Construction (Q1) — 3-Stage Pipeline

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| Utilization mean-reversion (OU process) | `models/structural.py:149-153` | **FC** | `du = kappa * (u_mean - u_prev) * dt + sigma * sqrt(dt) * dW` |
| Piecewise linear util->rate mapping | `models/structural.py:156-169` | **FC** | Two-segment slope: `rate_slope_below` / `rate_slope_above` around `optimal_utilization` |
| Morpho IRM path-dependency simulation | `models/morpho_irm.py:73-152`, `ensemble.py:129-141` | **FC** | Full adaptive curve IRM simulator wired into ensemble — Morpho markets use IRM paths in `"structural"` slot |
| CIR/CKLS Euler-Maruyama simulation | `models/cir.py:147-195` | **FC** | `dr = κ(θ-r)dt + σ*r^γ*dW` with reflection at zero; gamma=0.5 for standard CIR |
| ARIMA mean + GARCH forward-step vol | `models/arima.py:271-289` | **FC** | GARCH variance recursion `h[t] = ω + (α+β)*h[t-1]` produces time-varying vol per timestep |
| Regime-adaptive ensemble weights | `models/regime.py:193-269`, `ensemble.py:206` | **FC** | Continuous exponential fading + inverse-variance blending; `model_errors` piped from handler→ensemble→`get_regime_weights()` |
| Per-tenor TWAR with median/CI/std | `models/ensemble.py:172-208` | **FC** | `np.median`, `np.percentile(5/95)`, `np.std` per tenor bucket |

**Section: 7 FC — Fully Conforming**

---

### 3. Traditional Models (Q3)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| CIR MLE with non-central chi-squared | `models/cir.py:38-143` | **FC** | `scipy.stats.ncx2.logpdf()` with proper `df` and `nc` parameterization |
| L-BFGS-B optimization, Feller enforcement | `models/cir.py:110-116,78-82` | **FC** | `method="L-BFGS-B"`, bounds, `2*kappa*theta <= sigma**2` returns 1e12 |
| Rolling windows: 180d Aave, 30d Morpho | `config.py:219-220` | **FC** | `cir_calibration_window_days=180`, `cir_morpho_window_days=30` |
| ARIMA auto_arima stepwise (max order 5) | `models/arima.py:97-107` | **FC** | `pmdarima.auto_arima(max_p=5, max_q=5, max_d=2, stepwise=True)` |
| GARCH(1,1) Student-t innovations | `models/arima.py:207-214` | **FC** | `arch_model(vol="Garch", p=1, q=1, dist="StudentsT")` |
| VAR with AIC lag selection | `handler.py:501-515`, `models/arima.py:140-189` | **FC** | Two-pass architecture with `VARResult` dataclass; residual bootstrap expands VAR into full multi-path simulation |
| Granger causality testing | -- | **NI** | Not implemented anywhere |
| Markov Regime-Switching (Hamilton filter) | `models/regime.py:292-349`, `handler.py:265-281` | **FC** | `fit_markov_regime_switching()` called from handler after `detect_regime()`; blends with heuristic composite as early-warning overlay |
| CKLS generalization (gamma as free param) | `models/cir.py:198-291`, `handler.py:230-233` | **FC** | `calibrate_ckls()` called as primary calibration in handler with fallback to standard CIR; `simulate_paths()` uses fitted gamma |
| Inverse-variance ensemble weighting | `models/regime.py:258-268`, `handler.py:339-388` | **FC** | `model_errors` loaded from S3 cache, piped through ensemble to `get_regime_weights()`; lightweight backtest stores errors each run |

**Section: 9 FC, 0 MC, 0 PC, 1 NI — Fully Conforming**

---

### 4. Factors & Weightings (Q4)

| Factor | Paper Weight | File(s) | Rating | Evidence |
|--------|-------------|---------|--------|----------|
| Current borrow rate (r0) | Tier 1 | `handler.py:157` | **FC** | `r0_wad = int(rates_wad[-1])` directly from preprocessed series |
| Pool utilization | Tier 1 | `data/archive_rpc.py`, `structural.py` | **FC** | Fetched via RPC, used in structural model + regime signal |
| IRM parameters (kink/slopes) | Tier 1 | `models/structural.py` | **MC** | Inferred from data via `np.polyfit`, not read from on-chain IRM contract |
| Competing yields (~12%) | Tier 2 | `handler.py:371-385` | **FC** | Fetches from `COMPETING_YIELD_POOLS` via DefiLlama, computes mean, passes to `detect_regime()` |
| Borrower demand (~10%) | Tier 2 | -- | **NI** | No implementation; would require indexer Borrow event indexing |
| BTC price & vol (~8%) | Tier 2 | `data/factors.py:22-93`, `handler.py:340-343` | **MC** | Fetched (CoinGecko primary, Binance fallback), used in regime composite only, not as direct forecast factor |
| Protocol flows (~5%) | Tier 2 | -- | **NI** | No implementation; requires Morpho reallocator + whale tracking |
| Fed funds / Treasury (~6%) | Tier 3 | `handler.py:361-369`, `data/factors.py:96-142` | **FC** | Fetches `FEDFUNDS` from FRED API, passes to `detect_regime()` as `fed_funds_rate` |
| DeFi TVL migration (~4%) | Tier 3 | `data/factors.py:174-262`, `handler.py:480-490` | **FC** | `fetch_protocol_tvl()` + `compute_tvl_correlation()` called in `lambda_handler()`, `tvl_correlation` passed to `detect_regime()` |
| USDC supply health (~3%) | Tier 3 | `handler.py:345-359`, `data/factors.py:145-171` | **FC** | Computes delta vs cached previous supply, passes to `detect_regime()` as `usdc_supply_delta` |
| Governance pipeline (~2%) | Tier 3 | -- | **NI** | No governance event indexing |

**Section: 6 FC, 2 MC, 0 PC, 3 NI — Mostly Conforming**

---

### 5. Numerical Example (Q2)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| TWAR computation matches pseudocode | `models/ensemble.py:36-50` | **FC** | `mean(hourly rates over [0, T])` with horizon clamping |
| Full 6-stage pipeline with factor wiring | `handler.py:314-438` | **FC** | All factors (BTC vol, USDC supply, FRED, competing yields) fetched in `lambda_handler()` and passed through to per-market pipeline |
| Output format (median/CI/stddev per tenor) | `output/forecast.py:19-31` | **FC** | `OraclePostPayload` dataclass with `base_rates`, `ci_lowers`, `ci_uppers`, `std_devs` |

**Section: 3 FC — Fully Conforming**

---

### 6. Data Sourcing (Q5)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| DefiLlama daily APY history | `data/defillama.py` | **FC** | Fetches from `yields.llama.fi`, converts APY to WAD |
| Archive RPC intraday (Aave + Morpho) | `data/archive_rpc.py` | **FC** | Block-by-block sampling at configurable intervals |
| APY~=APR simplification (acknowledged) | `data/defillama.py:apy_to_apr_wad()` | **MC** | Simple conversion; paper acknowledges approximation is valid at DeFi rate ranges |
| Cross-validation DL vs RPC (>50bp alert) | `data/preprocessing.py:81-124` | **FC** | Daily aggregation, inner join, `divergence_bps` computation, threshold from `MODEL_CONFIG` |
| Z-score outlier removal | `data/preprocessing.py:142-161` | **FC** | `z_threshold=4.0`, standard z-score filter |
| Hourly resampling + gap interpolation | `data/preprocessing.py:127-181` | **FC** | `.resample("1h").ffill()` then `.interpolate(method="linear", limit=24)` |
| S3 Parquet caching | `data/cache.py` | **FC** | `load_dataframe()`/`save_dataframe()` with incremental merge in handler |
| BTC prices (CoinGecko + Binance fallback) | `data/factors.py:22-70` | **FC** | CoinGecko primary (US Lambda), Binance fallback (local dev) |
| FRED macro data | `handler.py:361-369`, `data/factors.py:96-142` | **FC** | `fetch_fred_series(FRED_FED_FUNDS)` called in `lambda_handler()`, result passed through pipeline |

**Section: 8 FC, 1 MC — Fully Conforming**

---

### 7. Shortcomings & Uncertainty (Q6)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| Shorter Morpho window (limited history) | `config.py:220` | **MC** | 30d vs 180d, paper acknowledges this limitation |
| CIR positivity enforcement | `models/cir.py:186,192` | **FC** | `np.maximum(r_prev, 1e-8)` reflection + `np.maximum(..., 0)` post-step |
| Regime detection helps non-stationarity | `models/regime.py:48-170`, `handler.py:265-281` | **FC** | 7-signal heuristic composite + Markov MRS overlay active in handler; MRS boosts regime when it disagrees |
| Governance jump detection | -- | **NI** | No governance event monitoring |
| Morpho IRM path-dependency awareness | `models/morpho_irm.py:73-152`, `handler.py:241-247` | **FC** | Adaptive curve simulator wired into handler; Morpho markets use IRM paths instead of generic structural |

**Section: 3 FC, 1 MC, 0 PC, 1 NI — Mostly Conforming**

---

### 8. Black Swan / Tail Risk (Q7)

| Mitigation | File(s) | Rating | Evidence |
|-----------|---------|--------|----------|
| USDC depeg / supply monitoring | `handler.py:345-359`, `models/regime.py:103-106` | **FC** | Supply delta computed from cached previous, passed to regime; large decrease maps to stress signal |
| BTC crash -> regime detection | `data/factors.py:73-93`, `handler.py:340-343` | **MC** | BTC 30d vol fetched, normalized, weighted 28% for Morpho / 10% for Aave in composite |
| Governance attack monitoring | -- | **NI** | No governance event indexing |
| Circuit breakers / rate bounds | `output/forecast.py:33-72`, `handler.py:275` | **FC** | `validate_forecasts()` checks CI ordering, non-negative stddev, min/max rate bounds; called before posting |
| Forecast drift detection | `handler.py:264-269`, `monitoring/tracker.py:155-189` | **FC** | `check_forecast_drift()` compares with previous S3-cached forecast; configurable `drift_threshold_bps` |

**Section: 3 FC, 1 MC, 0 PC, 1 NI — Mostly Conforming**

---

### 9. Testing & Validation (Q8)

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| Walk-forward backtesting | `validation/backtest.py:104-187`, `handler.py:339-388` | **FC** | `run_walk_forward()` integrated as lightweight backtest in handler; runs each pipeline execution, stores errors to S3 for inverse-variance calibration |
| Error metrics (RMSE, MAE, coverage) | `validation/metrics.py:16-68` | **FC** | `compute_rmse()`, `compute_mae()`, `compute_ci_coverage()` — all three paper-specified metrics |
| Realized-vs-forecast comparison | `validation/backtest.py:69-101`, `handler.py:339-388` | **FC** | `fetch_realized_rates()` called in handler; walk-forward compares forecasts to realized rates each run |
| Component ablation testing | -- | **NI** | No framework to test individual model contributions; requires accumulated backtest history |
| Adversarial monitoring | -- | **NI** | No anomaly detection on live forecasts; requires production telemetry |
| CloudWatch metrics publishing | `monitoring/tracker.py:72-152` | **FC** | `KairosSwap/PricingOracle` namespace, per-tenor dimensions, batched publishing |
| Unit/integration tests | `tests/` (14 files) | **FC** | 14 test files covering CIR, config, DeFiLlama, ensemble, pipeline, preprocessing, regime, and all 6 phases |

**Section: 5 FC, 0 MC, 0 PC, 2 NI — Mostly Conforming**

---

### 10. Appendix A: CIR Calibration

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| MLE with ncx2 density (pymle-style) | `models/cir.py:75-101` | **FC** | Full `ncx2.logpdf` with correct `c`, `df`, `nc` parameterization + Jacobian |
| CKLS generalization (gamma free param) | `models/cir.py:198-291`, `handler.py:230-233` | **FC** | `calibrate_ckls()` is now the primary calibration call in handler; falls back to standard CIR on failure |

**Section: 2 FC — Fully Conforming**

---

### 11. Appendix B: ARIMA/VAR/GARCH

| Claim | File(s) | Rating | Evidence |
|-------|---------|--------|----------|
| pmdarima auto_arima | `models/arima.py:73-127` | **FC** | Stepwise search, configurable max order, AIC model selection |
| VAR with statsmodels | `handler.py:501-515`, `models/arima.py:140-189` | **FC** | `VARResult` dataclass with residuals; residual bootstrap produces full multi-path simulation in ensemble |
| Granger causality tests | -- | **NI** | Not implemented; diagnostic tool, not accuracy-critical |
| GARCH(1,1) arch package | `models/arima.py:181-235` | **FC** | Student-t innovations, conditional volatility extraction |
| GARCH forward-step volatility | `models/arima.py:271-289` | **FC** | Variance recursion `h[t] = ω + (α+β)*h[t-1]` with proper scaling; replaces previous constant `conditional_vol[-1]` |

**Section: 4 FC, 0 MC, 0 PC, 1 NI — Fully Conforming**

---

## Aggregate Scorecard

| Section | FC | MC | PC | NI | Grade |
|---------|----|----|----|----|-------|
| 1. Foundations | 6 | 0 | 0 | 0 | **Fully Conforming** |
| 2. Model Construction (Q1) | 7 | 0 | 0 | 0 | **Fully Conforming** |
| 3. Traditional Models (Q3) | 9 | 0 | 0 | 1 | **Fully Conforming** |
| 4. Factors & Weightings (Q4) | 6 | 2 | 0 | 3 | Mostly Conforming |
| 5. Numerical Example (Q2) | 3 | 0 | 0 | 0 | **Fully Conforming** |
| 6. Data Sourcing (Q5) | 8 | 1 | 0 | 0 | **Fully Conforming** |
| 7. Shortcomings (Q6) | 3 | 1 | 0 | 1 | Mostly Conforming |
| 8. Black Swan (Q7) | 3 | 1 | 0 | 1 | Mostly Conforming |
| 9. Testing (Q8) | 5 | 0 | 0 | 2 | Mostly Conforming |
| 10. Appendix A | 2 | 0 | 0 | 0 | **Fully Conforming** |
| 11. Appendix B | 4 | 0 | 0 | 1 | **Fully Conforming** |
| **TOTALS** | **56** | **5** | **0** | **9** | |

**Overall: 56 FC + 5 MC = 61/70 conforming (87%), 56/70 FC (80%)** — up from 42 FC in v2.

---

## Changes Since v2 Audit (2026-03-12)

Phase 7 wiring: 14 MC claims upgraded to FC by connecting existing modules into the handler/ensemble pipeline.

### v3 Upgraded Ratings (Phase 7)

| Task | Claim(s) | Old → New | Evidence |
|------|----------|-----------|----------|
| Wire CKLS calibration | Q3 (CKLS), App A (gamma) | MC → **FC** | `handler.py:230-233` — `calibrate_ckls()` primary, fallback to CIR |
| Wire TVL correlation | Q4 (TVL migration) | MC → **FC** | `handler.py:480-490` — fetches Aave+Morpho TVL, computes correlation |
| Wire Morpho IRM | Foundations (Morpho), Q1 (IRM), Q6 (IRM awareness) | MC → **FC** | `handler.py:241-247`, `ensemble.py:129-141` — IRM replaces structural slot |
| Wire Markov RS | Q3 (MRS), Q6 (regime rigor) | MC → **FC** | `handler.py:265-281` — MRS early-warning overlay on heuristic composite |
| Pipe inverse-variance | Q1 (weights), Q3 (inv-var) | MC → **FC** | `ensemble.py:206`, `handler.py:522-529` — model_errors from S3 cache |
| VAR residual bootstrap | Q3 (VAR), App B (VAR) | MC → **FC** | `arima.py:VARResult`, `ensemble.py:153-184` — bootstrap from fitted residuals |
| Walk-forward integration | Q8 (backtest), Q8 (realized-vs-forecast) | MC → **FC** | `handler.py:339-388` — lightweight backtest each run, stores errors to S3 |

### Score Migration

| Rating | v1 Count | v2 Count | v3 Count | Delta (v2→v3) |
|--------|----------|----------|----------|---------------|
| FC | 30 | 42 | 56 | +14 |
| MC | 9 | 19 | 5 | -14 |
| PC | 9 | 0 | 0 | 0 |
| NI | 21 | 9 | 9 | 0 |
| **Conforming (FC+MC)** | **39/69 (57%)** | **61/70 (87%)** | **61/70 (87%)** | **0** |
| **FC rate** | **30/69 (43%)** | **42/70 (60%)** | **56/70 (80%)** | **+20pp** |

Note: Total conforming stays at 61/70 (MC→FC upgrades don't change conformity count), but FC rate rises from 60% to 80%.

---

## Remaining NI Items (9 claims, 6 distinct gaps)

### Gap 1: Granger Causality Testing (Q3, App B)
- **Claims affected:** 2
- **Impact:** Diagnostic — validates whether cross-rate dynamics carry predictive power before adding VAR
- **Remediation:** `from statsmodels.tsa.stattools import grangercausalitytests` against the same series pairs used in VAR
- **Priority:** Low — VAR is already wired; Granger is a validation step, not accuracy-critical

### Gap 2: Borrower Demand Modeling (Q4)
- **Claims affected:** 1
- **Paper weight:** ~10%
- **Impact:** Medium — borrower behavior drives utilization, which drives rates
- **Remediation:** Requires indexer to index `Borrow`/`Repay` events; compute net borrow flow as regime signal
- **Blocker:** Indexer does not currently track these events

### Gap 3: Protocol Flows (Q4)
- **Claims affected:** 1
- **Paper weight:** ~5%
- **Impact:** Low-medium — whale movements and Morpho reallocator actions cause rate spikes
- **Remediation:** Monitor large `Supply`/`Withdraw` events via indexer; track Morpho `PublicAllocator` calls
- **Blocker:** Indexer does not currently track these events

### Gap 4: Governance Pipeline (Q4, Q6, Q7)
- **Claims affected:** 3
- **Paper weight:** ~2%
- **Impact:** Low (tail risk) — governance proposals can change IRM parameters or add/remove markets
- **Remediation:** Index `ProposalCreated`/`ProposalExecuted` events; trigger alert when IRM-related proposals pass
- **Blocker:** Governance event indexing not implemented

### Gap 5: Component Ablation Testing (Q8)
- **Claims affected:** 1
- **Impact:** Medium — quantifies each model's marginal contribution to ensemble accuracy
- **Remediation:** Run walk-forward backtest with each model removed; compare RMSE
- **Blocker:** Requires accumulated forecast history from production runs

### Gap 6: Adversarial Monitoring (Q8)
- **Claims affected:** 1
- **Impact:** Medium — detects anomalous forecast patterns (stuck values, extreme jumps, distribution collapse)
- **Remediation:** Statistical tests on rolling forecast distributions; alerting via CloudWatch anomaly detection
- **Blocker:** Requires production forecast telemetry (sufficient run history)

---

## Remaining MC Items (5 claims, non-upgradable)

These 5 MC claims are design trade-offs or data constraints, not missing implementations:

- **IRM parameters (Q4):** Inferred from data via `np.polyfit`, not read from on-chain IRM contract — design trade-off
- **BTC vol as direct factor (Q4):** Used in regime composite only, not as direct forecast factor — causal mechanism unclear
- **BTC crash regime-only (Q7):** BTC 30d vol weighted 28% for Morpho / 10% for Aave in composite — design choice
- **Shorter Morpho window (Q6):** 30d vs 180d — data availability constraint; self-resolves as history accumulates
- **APY~=APR simplification (Q5):** Paper acknowledges approximation is valid at DeFi rate ranges

---

## Known Production Constraints

| Constraint | Paper Spec | Production | Reason |
|-----------|-----------|-----------|--------|
| MC paths | 10,000 | 5,000 | Lambda 3GB memory ceiling |
| RPC lookback | 30 days | 14 days | Lambda 900s timeout |
| BTC source | Binance | CoinGecko | US IP geo-block |
| scipy | Latest | <1.15 | numpy 2.x GCC build issue on Lambda |

---

## File Inventory

| File | Lines | Role |
|------|-------|------|
| `handler.py` | 564 | Lambda entry point, 6-stage pipeline orchestrator (CKLS, MRS, IRM, TVL, backtest wired) |
| `config.py` | 303 | Markets, model params, ABIs, AWS config |
| `data/archive_rpc.py` | -- | Aave + Morpho historical rate fetcher (archive RPC) |
| `data/cache.py` | -- | S3 read/write cache for DataFrames and JSON |
| `data/defillama.py` | -- | DefiLlama pool history fetcher |
| `data/factors.py` | 263 | BTC vol, FRED, USDC supply, TVL correlation |
| `data/preprocessing.py` | -- | Merge, outlier removal, hourly resampling, gap fill |
| `models/arima.py` | 311 | ARIMA + VAR (VARResult with residuals) + GARCH (forward-step variance) |
| `models/cir.py` | 292 | CIR MLE + CKLS calibration + Euler-Maruyama simulation |
| `models/ensemble.py` | 245 | Regime-weighted ensemble MC + TWAR (Morpho IRM + VAR bootstrap + inverse-variance) |
| `models/morpho_irm.py` | 153 | Morpho AdaptiveCurveIRM simulator |
| `models/regime.py` | 350 | Regime detection (7 signals) + ensemble weighting |
| `models/structural.py` | 175 | Utilization OU + piecewise rate model |
| `monitoring/tracker.py` | -- | S3 forecast logging, CloudWatch, drift detection |
| `output/forecast.py` | 131 | Payload builder, circuit-breaker validation |
| `output/poster.py` | -- | On-chain posting via web3 signed tx |
| `validation/backtest.py` | 218 | Walk-forward backtester (standalone CLI) |
| `validation/metrics.py` | 97 | RMSE, MAE, CI coverage, inverse-variance weights |
| `tests/` | 15 files | CIR, config, DL, ensemble, pipeline, preprocessing, regime, phases 1-7 (169 tests) |
