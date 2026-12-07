# Aave V3 · Mainnet · USDC — Data

> The validated datasets behind the Aave model. Built by datakit (market
> `aave_mainnet_usdc` in [markets.toml](../../../../../markets.toml); usage in
> [data/README.md](../../../../../data/README.md)). Manifest sidecars are the source of
> truth for ranges and provenance; the numbers below are the 2026-07-06 refresh.

## 1. Datasets

| Dataset | Kind | Rows | Blocks | Span | Version |
|---|---|---|---|---|---|
| `indices_1h` | raw | 29,884 | 16,497,000 – 25,461,900 | 2023-01-27 (USDC listing) → head | — |
| `liquidity_1h` | raw | 29,884 | same grid | same | — |
| `irm_regimes` | raw (event table) | 34 regimes | 16,496,802 → scan head | full listing history | — |
| `panel_1h` | derived | 29,884 | same grid as raw | same | `aave-panel-v1` |

Sampling: hourly 300-block grid, end-exclusive (reorg safety — see data/README.md).
`irm_regimes` is a full rescan each run, not incremental — deliberate, the table is tiny.

Columns, in brief:

- **`indices_1h`** — `variableBorrowIndex`, `liquidityIndex` (RAY uint256, stored as strings
  for exactness).
- **`liquidity_1h`** — `total_variable_debt`, `available_liquidity`, `liquidity_source`
  (`atoken` → `virtual` at the V3.2 boundary). Stable debt is excluded (deprecated, zero
  across the sample).
- **`irm_regimes`** — one row per IRM parameter regime: `u_kink`, `base_rate`, `slope1`,
  `slope2` (WAD-normalized floats), block range, `strategy_address`; read-verified against
  on-chain state.
- **`panel_1h`** — the model input: everything above joined per grid block, plus
  `utilization` and the live regime's parameters snapped to each row.

## 2. Validation

Every dataset is invariant-checked at write time (recorded in its manifest):

- all: no nulls; gapless 300-block grid (except `irm_regimes`: contiguous,
  non-overlapping block ranges)
- indices: monotone non-decreasing, ≥ 1e27
- utilization ∈ [0, 1]
- `liquidity_source`: exactly one `atoken` → `virtual` switch (V3.2, block 20,398,674)

## 3. What calibration consumes today

The deployed μ table was calibrated from three **lab cache CSVs** (borrow index,
utilization, IRM regimes), which predate datakit. `panel_1h` + `irm_regimes` carry every column the calibration consumes
(verified column-by-column); the switch to datakit inputs happens at the next
recalibration as a diff-only parity check — the deployed table is not touched before then
(a data change is a calibration change).

## 4. EDA

Exploratory analysis lives in the research lab (not in this repo). Findings get promoted
here when they become load-bearing for a decision.

## 5. Caveats

- The regime scan starts at USDC **listing** (block 16,496,802, 2023-01-27), not V3
  deployment — earlier regimes never priced this reserve.
- Pre-V3.2 rows read liquidity via aToken balance, post-V3.2 via virtual accounting; the
  one-way switch is validated, but the two sources are not bit-identical constructions.
- `panel_1h` refuses to derive if the regimes scan head lags the raw sample head (no
  regime extrapolation past what was scanned).
