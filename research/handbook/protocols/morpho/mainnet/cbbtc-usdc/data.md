# Morpho · Mainnet · cbBTC/USDC — Data

> The validated datasets behind the Morpho model. Built by datakit (market
> `morpho_mainnet_cbbtc_usdc` in [markets.toml](../../../../../markets.toml); usage in
> [data/README.md](../../../../../data/README.md)). Manifest sidecars are the source of
> truth for ranges and provenance; the numbers below are the 2026-07-06 refresh.

## 1. Datasets

| Dataset | Kind | Rows | Blocks | Span | Version |
|---|---|---|---|---|---|
| `market_state_1h` | raw | 15,942 | 20,679,600 – 25,461,900 | 2024-09-04 (market creation) → head | — |
| `panel_1h` | derived | 15,942 | same grid | same | `morpho-accrue-v1` |

Sampling: hourly 300-block grid, end-exclusive. Source is **archive RPC**, not the public
GraphQL API — exact uint256 precision, and the API exposes neither the on-chain borrow
index nor `rateAtTarget`.

Columns, in brief:

- **`market_state_1h`** — the UNPROJECTED stored struct exactly as read
  (`totalSupplyAssets/Shares`, `totalBorrowAssets/Shares`, `lastUpdate`, `fee`; uint256 as
  strings) plus the IRM's `borrowRatePerSecondWad` and `rateAtTarget` per grid block.
- **`panel_1h`** — the accrual replay projected to each sample instant: live totals,
  `borrowIndexLazy`/`borrowIndexLive`, `utilization`, `borrowRateApr`, `borrowApy`,
  `apyAtTarget`. The replay is **verified bit-for-bit against on-chain `AccrueInterest`
  events**; a replay change is a version bump + rebuild, never a refetch.

## 2. Validation

Every dataset is invariant-checked at write time (recorded in its manifest): no nulls,
gapless 300-block grid, utilization ∈ [0, 1]. Market identity is pinned: the market id was
verified at onboarding and every fetch resolves and logs the market's params
(see protocol.md §1 for the decoy warning).

## 3. What calibration consumes today

The adopted μ table (`mu_table_morpho_cbbtc_usdc.json`, content hash `1d17669160fc2919`)
was calibrated from the **lab API cache** (`morpho_cbbtc_usdc_mainnet_hourly_api.csv`),
with the split pre < 2025-01-01 (bootstrap, dropped) / calib < 2025-09-02 / eval after.
Independence counts in that window: 243 / 8 / 4 / 2 / 1 / 0 non-overlapping windows for
1/30/60/90/180/365d.

It migrates to datakit `panel_1h` at the first recalibration; the A/B is already done —
band edges move ≤25% of band width, conservative direction (methodology §3).

## 4. EDA

Exploratory analysis lives in the research lab (not in this repo). Findings get promoted
here when they become load-bearing for a decision.

## 5. Caveats

- `rateAtTarget` is the stored value as of `lastUpdate`, **not projected to the sample
  instant** — gaps are minutes on this market, but it is not instantaneous truth.
- The pre-2025 bootstrap phase is excluded from calibration (`split == 'pre'`) — thin,
  unrepresentative early-market dynamics.
- Everything is calibrated on this single market; nothing here claims cross-market
  validity.
- `panel_1h` refuses to derive if raw data is ahead of the last derivation (stale-derive
  guard); exports carry the same guard.
