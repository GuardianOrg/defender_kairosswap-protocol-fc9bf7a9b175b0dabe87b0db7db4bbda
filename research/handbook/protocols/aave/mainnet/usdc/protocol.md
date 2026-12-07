# Aave V3 · Mainnet · USDC — Protocol Specifics

> Everything market-specific about how Aave's rates work and how we get data out of it.

## 1. Addresses & references

> Verified on-chain 2026-07-01 (mainnet head block 25,438,386). Revisit/re-verify when we write this section in full.

| Role | Address | Notes / verification |
|------|---------|----------------------|
| Aave V3 Pool (proxy) | `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2` | `AddressesProvider.getPool()` returns this |
| PoolAddressesProvider | `0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e` | root of trust (Aave address book); resolves the PoolConfigurator for the regime scan |
| USDC | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | `symbol()=USDC`, `decimals=6` |
| aEthUSDC (aToken) | `0x98C23E9d8f34FEFb1B7BD6a91B7FF122F4e16F5c` | matches `getReserveData(USDC).aToken`; `UNDERLYING=USDC` |
| variableDebtEthUSDC | `0x72E95b8931767C79bA4EeE721354d6E99a61D004` | matches `getReserveData(USDC).variableDebt`; `UNDERLYING=USDC` |
| InterestRateStrategy (current) | `0x9ec6F08190DeA04A54f8Afc53Db96134e5E3FdFB` | current IRM impl; **history is regime-tracked**, not a single address (§3) |

> ⚠️ **Stable debt is intentionally excluded.** The address previously hardcoded as `USDC_SDEBT`
> (`0x102633152313C81cD80419b6EcF66d14Ad68949A`) is in fact `stableDebtEthWETH` (underlying **WETH**,
> not USDC). Aave's own `getReserveData(USDC).stableDebtTokenAddress` also returns this after
> stable-debt deprecation — the slot is no longer meaningful. `totalSupply()=0` across the model's
> regime, so it never affects utilization. datakit **excludes stable debt entirely** (§4).

## 2. IRM mechanics

**Rate curve.** A piecewise-linear kink model on utilization `u = debt/(debt + available)`:

    rate(u) = base + slope1 · u/u_kink                                   u ≤ u_kink
            = base + slope1 + slope2 · (u − u_kink)/(1 − u_kink)         u > u_kink

Rates are annualized simple intensities (RAY-scaled on-chain). Below the kink borrowing is
cheap and rate-insensitive; above it, slope2 makes every point of utilization expensive —
the mechanism the premium model prices through (methodology §2).

**Accrual.** The borrow side compounds per second: the `variableBorrowIndex` grows by a
binomial expansion of `(1 + rate/YEAR)^Δt` at every interaction, so the index ratio is the
exact realized borrow cost (the settlement identity). The supply side (`liquidityIndex`)
accrues linearly between interactions — immaterial at this market's interaction frequency,
but the reason the borrow index is the settlement-grade object. Both indices are read via
two Pool views (`getReserveNormalizedVariableDebt/Income`) that have stayed stable across
V3.0→V3.3 while `getReserveData`'s struct churned.

**What governance can change:** the curve parameters — by swapping the strategy contract
(`ReserveInterestRateStrategyChanged` on the PoolConfigurator) or, since V3.1, editing
parameters in place (`RateDataUpdate` on the strategy). Both are events, which is what
makes the regime timeline (§3) reconstructable.

**One structural break:** at V3.2 (block 20,398,674, 2024-07-27) the IRM's "available
liquidity" input switched from the aToken's token balance to an internal virtual balance.
Utilization computed across that boundary must use the same source the IRM used —
recorded per row as `liquidity_source` in the data.

## 3. IRM parameters

Current regime (idx 33, since block 24,605,101 / 2026-03-07):

| Param | Value |
|---|---|
| `u_kink` (optimal utilization) | 0.92 |
| `base_rate` | 0.0 |
| `slope1` | 0.04 |
| `slope2` | 0.10 |

**History:** 34 regimes since USDC's listing (`ReserveInitialized`, block 16,496,802,
2023-01-27) — governance retunes this market's curve roughly monthly. The timeline is
**event-triggered and read-verified**: candidate change blocks come from the two event
types above, parameters are then read from the strategy contract at each candidate block,
and consecutive no-ops are dropped. Models never assume a static curve — calibration reads
the regime live at each block (the `panel_1h` join), and the premium's regime term
explicitly charges for mid-swap parameter changes (methodology §3).

## 4. Data: fetch → derive

Canonical datasets are built by datakit (market `aave_mainnet_usdc` in
[markets.toml](../../../../../markets.toml); usage in
[data/README.md](../../../../../data/README.md)):

- **raw** `indices_1h` (both indices, exact uint256), `liquidity_1h` (debt + available
  liquidity + source), `irm_regimes` (the §3 timeline; full rescan each run — a stale
  regime cache would poison everything downstream).
- **derived** `panel_1h` — the joined per-block view: indices, liquidity, utilization
  `v/(v+available)`, and the regime live at that block. Rebuilt from raw in seconds.

Everything is invariant-gated at write (gapless hourly grid, monotone indices ≥ 1e27,
utilization ∈ [0,1], one-way atoken→virtual switch, contiguous regimes) and
provenance-stamped (manifests). Stable debt is excluded (§1). Values were verified
byte-identical against the pre-datakit pipeline and spot-checked against fresh RPC reads
at adoption.
