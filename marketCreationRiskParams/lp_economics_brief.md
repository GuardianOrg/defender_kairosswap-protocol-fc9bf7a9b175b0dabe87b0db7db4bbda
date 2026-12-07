# LP Economics — 90d Aave USDC Market (Condensed)

*Source model: [03_naive_empirical_expanding.ipynb](03_naive_empirical_expanding.ipynb). Full analysis: [lp_economics_summary.md](lp_economics_summary.md).*

## Summary

For KairosSwap's V1 launch on the 90-day Aave USDC borrow rate market, our pricing model projects LP yields of **17 – 194% APY** depending on pool utilization (10–75%) and leverage multiplier (1x–3x). Capital efficiency is high: **$220K – $330K of LP capital can support $100M of annual swap volume** at 50% utilization. Returns scale linearly with both utilization and leverage, and compress over time as the pool grows relative to trader demand. LPs are exposed to losses if realized rates diverge significantly from the model's forecast over the swap tenor.

## Inputs

| Input | Value |
|---|---|
| Tenor | 90 days |
| `baseRate` (bias-corrected) | 5.40% APY |
| `riskPremium` (half of empirical CI90 width) | 1.15pp |
| `swapRate` quoted to buyer (BUY_FLOATING) | 6.55% |
| `swapRate` quoted to buyer (BUY_FIXED) | 4.25% |
| Bid-ask spread | 2.30pp annualized |

## Expected LP Annual Return on Capital

**Methodology**: The model is calibrated on ~14 months of hourly Aave V3 USDC mainnet rate data (Feb 2025 – April 2026, 311 walk-forward entry points at the 90-day tenor). For each swap, the LP posts collateral of `baseRate × T / M` per dollar of notional and earns the `riskPremium × T` in expected profit at the model's median forecast. The per-swap return on collateral is therefore `(riskPremium / baseRate) × M`, which annualizes over the ~4 swap cycles per year (`365 / 90`) and scales by the share of LP capital actively backing live swaps. The leverage multiplier `M` is capped per market such that buyer liquidations only trigger when realized TWAR exceeds the 99% CI of the rate forecast — historically not observed for Aave USDC.

**Formula**: `ROC = u × M × 86.2%` where `u` = pool utilization, `M` = `leverageMultiplier`, and `86.2% = (riskPremium / baseRate) × (365 / T) = (1.15 / 5.40) × 4.06`.

| `M` ↓ \ `u` → | 10% | 25% | 50% | 75% | 90% |
|---|---|---|---|---|---|
| **1x** | 8.6% | 21.6% | 43.1% | 64.7% | 77.6% |
| **2x** | 17.2% | 43.1% | 86.2% | 129.3% | 155.2% |
| **3x** | 25.9% | 64.7% | 129.3% | 194.0% | 232.7% |
| **4x** | 34.5% | 86.2% | 172.4% | 258.6% | 310.3% |

Assumes realized rate lands at the model's bias-corrected midpoint, single-market one-direction LP allocation, continuous reinvestment, and no `utilFee` (which would increase returns at higher utilization).

## Pool Capital to Support Annual Swap Volume

At 50% utilization:

| Annual Volume | M = 1x | M = 2x | M = 3x | M = 4x |
|---|---|---|---|---|
| **$5M** | $33K | $16K | $11K | $8K |
| **$25M** | $164K | $82K | $55K | $41K |
| **$100M** | $658K | $329K | $219K | $164K |

LP capital efficiency is high — each $1 of LP collateral backs ~$75 of notional at M=1x. The binding constraint is buyer demand, not LP capacity.

## LP Downside — Stress Scenario

If realized TWAR comes in at **7.5%** (well beyond 99% CI):

| `M` | LP capital lost in 90d |
|---|---|
| 1x | 17.6% |
| 2x | 35.2% |
| 3x | 52.8% |
| 4x | 70.4% |

## Realistic Practical Cells

| Stage | Utilization | M | Expected APY |
|---|---|---|---|
| Conservative LP, early protocol | 25% | 1x | 21.6% |
| Moderate LP, early protocol | 25% | 2x | 43.1% |
| Moderate LP, mature | 50% | 2x | 86.2% |
| Aggressive LP, mature | 75% | 4x | 258.6% |

## Model Limitations

Limited backtest data (~14 months) doesn't span a full rate cycle, so tail risk may be underrepresented. Sample is skewed by a declining-rate regime, which may underestimate upside rate risk. ROC projections assume continuous reinvestment between swap cycles and current utilization; in practice, gaps between swaps, gas costs, divergence between buyer demand and allocated liquidity, as well as other factors may reduce realized yields over time.

## Five Key Points

| # | |
|---|---|
| 1 | **ROC is linear in M and u** — doubling either doubles return |
| 2 | **LP share % does not affect ROC** — only absolute PnL |
| 3 | **Buyer never liquidated inside 90% CI** — by construction |
| 4 | **High M leverages tail losses** — 4x means 70%+ capital loss in stress |
| 5 | **Constraint is buyer demand, not LP capacity** at the projected scales |

## Disclaimer

This document is for informational purposes only and does not constitute investment advice or a solicitation. All figures are model-based projections that may differ materially from actual results; no yields are guaranteed. Providing liquidity involves risk of loss, including from adverse rate movements, smart contract failures, oracle issues, parameter changes, and broader DeFi market risks. Confidential — not for redistribution without permission.
