# research/data — Canonical Market Datasets (datakit)

> Validated, provenance-stamped datasets behind the pricing research and calibration.
> Built and maintained by [`research/datakit`](../datakit/) from the declarative registry
> [`research/markets.toml`](../markets.toml). Documentation about the datasets lives in
> the handbook (`research/handbook/`); this tree holds the data itself.

## Layout

```
data/<protocol>/<chain>/<market>/
├── raw/                 immutable on-chain facts (parquet + manifest sidecars)
├── derived/             pure, versioned functions over raw (parquet + manifests)
└── *.csv                human-readable exports of the above (export-csv)
```

- **raw/** = facts keyed by block, fetched once, append-only, never reinterpreted.
- **derived/** = rebuilt from raw in seconds; a modeling-convention change is a
  `derivation_version` bump + rebuild, never a refetch.
- **`*.manifest.json`** records exactly what produced each file: code version, block
  range, row count, sha256, validation status. That's what makes a snapshot pinnable
  behind a published calibration artifact.

## Usage (from `research/`; python >= 3.11, see `requirements.txt`)

```bash
python -m datakit status                          # what exists, ranges, provenance
python -m datakit fetch <market>                  # incremental raw fetch (checkpointed)
python -m datakit derive <market>                 # rebuild derived from raw
python -m datakit validate --all                  # re-run invariants on stored data
python -m datakit export-csv <market>             # refresh the CSV exports
```

Markets are addressed by registry key (`aave_mainnet_usdc`, `morpho_mainnet_cbbtc_usdc`)
or data path (`aave/mainnet/usdc`). Adding a market = a new entry in `markets.toml`
(+ a protocol adapter under `datakit/protocols/` if it's a new protocol).

## Git policy

Everything under this tree except this README is **gitignored — regenerable by
definition**. Market folders appear on first fetch. When a calibration artifact
ships, pin its inputs as a frozen, dated snapshot (stage 2: S3; see handbook
decisions).

## Validation

Every write is gated by per-dataset invariants (see `datakit/validate.py` +
`datakit/protocols/*`): gapless hourly grid, no nulls, index monotonicity (≥ 1e27),
utilization ∈ [0,1], one-way atoken→virtual liquidity-source switch, contiguous
regime ranges. A violation aborts the save — bad data never enters the tree.

## Markets

### Aave V3 · Mainnet · USDC (`aave_mainnet_usdc`)

| Layer | Dataset | Columns | Notes |
|---|---|---|---|
| raw | `indices_1h` | block_number, timestamp, variableBorrowIndex, liquidityIndex | two stable Pool-proxy views (sidesteps getReserveData struct churn); RAY uint256 as strings |
| raw | `liquidity_1h` | block_number, timestamp, total_variable_debt, available_liquidity, liquidity_source | available liquidity mirrors what the IRM used at each block: `virtual` (V3.2+, since block 20,398,674) vs `atoken` before |
| raw | `irm_regimes` | regime_idx, start/end_block, start_timestamp, u_kink, base_rate, slope1, slope2, strategy_address | event-triggered, read-verified; full rescan each run |
| derived | `panel_1h` | indices + liquidity + utilization (`v / (v + available)`) + the IRM regime live at each block (regime_idx, u_kink, base_rate, slope1, slope2) | the joined per-market view; what `export-csv` writes |

Hourly grid (300 blocks), starting at the first grid block after USDC's listing.
Notes: stable debt is excluded (deprecated protocol-wide, zero across the model's
regime); the regime scan starts at USDC's listing (16,496,802 — `ReserveInitialized`,
2023-01-27), not contract deployment, so regime 0 starts when the market actually
existed. Docs: `handbook/protocols/aave/mainnet/usdc/`.

### Morpho · Mainnet · cbBTC/USDC (`morpho_mainnet_cbbtc_usdc`)

| Layer | Dataset | Contents |
|---|---|---|
| raw | `market_state_1h` | UNPROJECTED market struct (`totalSupply/BorrowAssets/Shares`, `lastUpdate`, `fee`) + `borrowRatePerSecondWad` (borrowRateView) + `rateAtTarget`, per hourly block |
| derived | `panel_1h` | accrual-projected (live) totals, `borrowIndexLazy/Live`, utilization, APR/APY, `apyAtTarget` — the `_accrueInterest` replay (verified against on-chain `AccrueInterest` events) as a versioned derivation |

Why raw stays unprojected: the replay is a modeling decision; keeping the stored
struct means a replay change is a `derivation_version` bump + rebuild (seconds),
never a refetch. The pinned market id was verified at onboarding
(`keccak(abi.encode(marketParams)) == marketId`); each fetch resolves and logs the
market's params. Sourced from archive RPC, not the public
GraphQL API: exact uint256 precision + the on-chain borrow index and `rateAtTarget`
the API doesn't expose.

**Caveats:** `rateAtTarget` is the stored value as of `lastUpdate`, not projected to
the sample instant (gaps are minutes on this market). The canonical source switched
API→RPC — re-run calibration on this data and diff the μ table before relying on it.
Docs: `handbook/protocols/morpho/mainnet/cbbtc-usdc/`.
