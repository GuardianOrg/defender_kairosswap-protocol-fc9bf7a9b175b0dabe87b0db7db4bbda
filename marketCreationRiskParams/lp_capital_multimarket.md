# LP Capital Required — Multi-Market

*Source model: [03_naive_empirical_expanding.ipynb](03_naive_empirical_expanding.ipynb). Single-market detail: [lp_economics_summary.md](lp_economics_summary.md). Brief: [lp_economics_brief.md](lp_economics_brief.md).*

## Summary

This document estimates the collateral required to fulfill various volume projections based on potential launch markets. The projections assume markets for 2 type of rates at launch: **USDC borrow rate** (Aave + Morpho, 6 markets at M=3x) and **ETH staking rate** (single provider, 3 markets at M=4x), each at 30d / 60d / 90d tenors — **9 markets / 9 createMarket calls / 18 directional sub-markets** in total. The projections assume 75% utilization and equal swap volume in each market:

- **USDC**: total LP capital ≈ **0.0760% of total annual volume**. $300M/yr → ~$227K LP capital.
- **ETH staking**: total LP capital ≈ **0.0316% of total annual volume**. $300M/yr → ~$94.6K LP capital. (Lower because baseRate is 3% vs USDC 5.4% and M is 4x vs 3x.)
- **Combined MoM growth at 50%**: a $1M starting active book (i.e. open interest) grows to **$86.5M by month 12**, requiring **~$3.2K LP capital in month 1, ~$7.2K in month 3, ~$24.1K in month 6, and ~$275K by month 12**, while generating **~$43K cumulative protocol fees** through year 1 (at 0.2% APR fee).
- **Combined MoM growth at 50% ($5M starting anchor)**: a $5M starting active book grows to **$432.5M by month 12**, requiring **~$16K LP capital in month 1, ~$36K in month 3, ~$120K in month 6, and ~$1.38M by month 12**, while generating **~$215K cumulative protocol fees** through year 1 (at 0.2% APR fee).

> **Terminology**: "Market" below means one createMarket call (pair). Capital totals are pair-level — they cover both directional sides combined, since `(V/2 + V/2) × factor = V × factor` for equal directional flow. M represents the leverageMultiplier market param. 

---

## Rate Type 1: USDC Borrow Rate (Aave + Morpho)

### Setup

| Input | Value |
|---|---|
| Markets (pairs) | 6: {Aave USDC, Morpho USDC} × {30d, 60d, 90d} |
| Directional sides | 12 (each pair has BUY_FIXED + BUY_FLOATING) |
| `baseRate` (bias-corrected) | 5.40% APY — assumed identical across all markets |
| `leverageMultiplier` (M) | 300% (3x) |
| Utilization (u) | 75% |
| Protocol fee rate | 0.20% APR |
| Demand split | Equal — each pair gets 1/6 of total annual volume |

### How Capital Scales by Tenor

LP collateral per swap is `notional × baseRate × (T/365) / M` (straight from [`SwapFormulas.calculateLPCollateral`](../../packages/hardhat/contracts/lib/SwapFormulas.sol#L108)). Annualized to a continuously-rolled book at utilization `u`:

```
pool_capital_per_market = annual_volume × baseRate × (T/365)² / M / u
```

Two effects compound to produce `T²`:
1. **Per-swap collateral scales with T** — collateral covers expected payments over the tenor; a 90d swap accrues 3× more total payments than a 30d swap.
2. **Recycling scales with 1/T** — at the same annual volume, 30d swaps recycle 3× as often, so only 1/3 the active book is open at any moment.

→ A 30d market needs **1/9** the capital of a 90d market at the same per-market annual volume.

### LP Capital Required Per Single Market

| Per-market annual volume | 30d | 60d | 90d |
|---|---|---|---|
| $5M | $0.8K | $3.2K | $7.3K |
| $10M | $1.6K | $6.5K | $14.6K |
| $25M | $4.1K | $16.2K | $36.5K |
| $50M | $8.1K | $32.4K | $73.0K |
| $100M | $16.2K | $64.9K | $145.9K |

### Total LP Capital Across All 6 USDC Markets

| Total annual volume | Per-market | 30d combined<br>(Aave + Morpho) | 60d combined | 90d combined | **Total LP capital** |
|---|---|---|---|---|---|
| $30M | $5M | $1.6K | $6.5K | $14.6K | **$22.7K** |
| $60M | $10M | $3.2K | $13.0K | $29.2K | **$45.4K** |
| $150M | $25M | $8.1K | $32.4K | $73.0K | **$113.5K** |
| $300M | $50M | $16.2K | $64.9K | $145.9K | **$227.0K** |
| $600M | $100M | $32.4K | $129.7K | $291.9K | **$454.0K** |
| $1.2B | $200M | $64.9K | $259.4K | $583.7K | **$908.0K** |

### Capital Distribution by Tenor (USDC)

| Tenor | Markets | Share of total LP capital |
|---|---|---|
| 30d | 2 | **7.1%** |
| 60d | 2 | **28.6%** |
| 90d | 2 | **64.3%** |

90d markets eat the bulk of the capital despite being only 33% of the market count. (Distribution is independent of utilization — only relative shares.)

### Protocol Fee Revenue (USDC)

Protocol fee per swap = `notional × feeRate × T/365` ([SwapCore.sol:617](../../packages/hardhat/contracts/SwapCore.sol#L617)). At feeRate = 0.20% APR (independent of utilization):

| Total annual volume | 30d combined | 60d combined | 90d combined | **Total annual fee** |
|---|---|---|---|---|
| $30M | $1.6K | $3.3K | $4.9K | **$9.9K** |
| $60M | $3.3K | $6.6K | $9.9K | **$19.7K** |
| $150M | $8.2K | $16.4K | $24.7K | **$49.3K** |
| $300M | $16.4K | $32.9K | $49.3K | **$98.6K** |
| $600M | $32.9K | $65.8K | $98.6K | **$197.3K** |
| $1.2B | $65.8K | $131.5K | $197.3K | **$394.5K** |

Effective fee rate = **0.0329% of total annual volume** (= 0.2% × avg_tenor/365 = 0.2% × 60/365).

---

## Rate Class 2: ETH Staking Rate

### Setup

| Input | Value |
|---|---|
| Markets (pairs) | 3: single ETH staking provider × {30d, 60d, 90d} |
| Directional sides | 6 (each pair has BUY_FIXED + BUY_FLOATING) |
| `baseRate` | 3.00% APY |
| `leverageMultiplier` (M) | 400% (4x) |
| Utilization (u) | 75% |
| Protocol fee rate | 0.20% APR |
| Demand split | Equal — each pair gets 1/3 of total annual volume |

Notional values quoted in USD-equivalent (assumes constant ETH price for projection purposes).

### LP Capital Required Per Single Market

| Per-market annual volume | 30d | 60d | 90d |
|---|---|---|---|
| $5M | $0.3K | $1.4K | $3.0K |
| $10M | $0.7K | $2.7K | $6.1K |
| $25M | $1.7K | $6.8K | $15.2K |
| $50M | $3.4K | $13.5K | $30.4K |
| $100M | $6.8K | $27.0K | $60.8K |

ETH markets need ~**42% of the LP capital** that USDC markets do at the same volume — lower baseRate (3% vs 5.4%) and higher leverage (4x vs 3x) compound to that. (Ratio is independent of utilization, which scales both equally.)

### Total LP Capital Across All 3 ETH Markets

| Total annual volume | Per-market | 30d | 60d | 90d | **Total LP capital** |
|---|---|---|---|---|---|
| $15M | $5M | $0.3K | $1.4K | $3.0K | **$4.7K** |
| $30M | $10M | $0.7K | $2.7K | $6.1K | **$9.5K** |
| $75M | $25M | $1.7K | $6.8K | $15.2K | **$23.6K** |
| $150M | $50M | $3.4K | $13.5K | $30.4K | **$47.3K** |
| $300M | $100M | $6.8K | $27.0K | $60.8K | **$94.6K** |
| $600M | $200M | $13.5K | $54.0K | $121.6K | **$189.1K** |

Aggregate ETH factor = **0.0316% of total annual volume**.

### Protocol Fee Revenue (ETH)

| Total annual volume | 30d | 60d | 90d | **Total annual fee** |
|---|---|---|---|---|
| $15M | $0.8K | $1.6K | $2.5K | **$4.9K** |
| $30M | $1.6K | $3.3K | $4.9K | **$9.9K** |
| $75M | $4.1K | $8.2K | $12.3K | **$24.7K** |
| $150M | $8.2K | $16.4K | $24.7K | **$49.3K** |
| $300M | $16.4K | $32.9K | $49.3K | **$98.6K** |
| $600M | $32.9K | $65.8K | $98.6K | **$197.3K** |

Effective fee rate = **0.0329% of total annual volume** (same as USDC since avg tenor and fee rate match).

---

## Combined: 12-Month MoM Growth Projections

This section projects **9 total markets** (6 USDC + 3 ETH) under MoM growth scenarios. Demand input switches to **active book size** (open interest at any moment) rather than annual volume — it's the more natural unit for compounding TVL projections, and produces cleaner scaling (LP capital scales linearly with tenor; protocol fee is tenor-independent at 0.2% APR on the book).

### Setup

| Input | Value |
|---|---|
| Total markets | 9 (6 USDC + 3 ETH) |
| Demand split | Equal — each market gets 1/9 of total active book |
| Starting active book (month 1) | **$1M** |
| Growth rates | 10%, 20%, 30%, 40%, 50% MoM |
| Horizon | 12 months |
| Other params | USDC: 5.4% / 3x · ETH: 3.0% / 4x · u=75% · fee=0.2% APR (all assets) |

**Linear scaling**: all numbers below scale linearly with the $1M starting active book. For a $5M start, multiply tabulated values by 5; for $10M, by 10.

### Conversion Factors: Active Book → LP Capital & Fees

> **What this is**: the multipliers that convert total open interest (active book) into dollars of LP capital required and dollars of annual fee revenue.
>
> **Why it matters**: with these factors, you can size the protocol at any open interest figure without redoing the per-market math — e.g. "$50M total open interest across the 9 markets → ~$159K LP capital required, ~$100K/yr in protocol fees." The MoM tables below apply these factors month by month as the book grows.

For every **$1 of total active book** split equally across all 9 markets (each market holds $1/9 ≈ $0.111):

| Tenor | LP capital factor | Annual fee factor |
|---|---|---|
| 30d (3 markets: 2 USDC + 1 ETH) | 0.053% | 0.067% |
| 60d (3 markets: 2 USDC + 1 ETH) | 0.106% | 0.067% |
| 90d (3 markets: 2 USDC + 1 ETH) | 0.159% | 0.067% |
| **Total (all 9 markets)** | **0.318%** | **0.200%** |

The **fee factor (0.200% APR)** is tenor-independent and utilization-independent — every market pays 0.2% APR on its active book by design of the protocol fee mechanism, so the system-wide fee is just 0.2% × total open interest.

The **capital factor (0.318% at u=75%)** scales linearly with tenor — longer-tenor swaps lock collateral for more time, so 90d markets eat ~3× the capital of 30d markets at the same active book. It also depends on utilization (drops if `u` rises) and per-market parameters (`baseRate`, `M`).

### Active Book Trajectory ($M)

Active book at month n = `$1M × (1+g)^(n-1)`.

| Month | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| 1 | $1.00M | $1.00M | $1.00M | $1.00M | $1.00M |
| 3 | $1.21M | $1.44M | $1.69M | $1.96M | $2.25M |
| 6 | $1.61M | $2.49M | $3.71M | $5.38M | $7.59M |
| 9 | $2.14M | $4.30M | $8.16M | $14.76M | $25.63M |
| 12 | $2.85M | $7.43M | $17.92M | $40.50M | $86.50M |

### LP Capital Required

`active_book × 0.318%`

| Month | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| 1 | $3.2K | $3.2K | $3.2K | $3.2K | $3.2K |
| 3 | $3.8K | $4.6K | $5.4K | $6.2K | $7.2K |
| 6 | $5.1K | $7.9K | $11.8K | $17.1K | $24.1K |
| 9 | $6.8K | $13.7K | $25.9K | $46.9K | $81.5K |
| 12 | **$9.1K** | **$23.6K** | **$57.0K** | **$128.8K** | **$275.0K** |

This is the **stock** of LP capital needed at the end of each month. Capital scales with current active book — LPs ramp deposits along with growth.

### Monthly Protocol Fee Revenue

`active_book × 0.2% / 12 = active_book × 0.0167%` (utilization-independent)

| Month | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| 1 | $167 | $167 | $167 | $167 | $167 |
| 3 | $202 | $240 | $282 | $327 | $375 |
| 6 | $269 | $415 | $618 | $896 | $1,265 |
| 9 | $358 | $717 | $1,361 | $2,461 | $4,272 |
| 12 | **$476** | **$1,238** | **$2,987** | **$6,750** | **$14,417** |

### Year 1 Summary

| Metric | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| Active book, end of month 12 | $2.85M | $7.43M | $17.92M | $40.50M | $86.50M |
| LP capital, end of month 12 | $9.1K | $23.6K | $57.0K | $128.8K | $275.0K |
| Annualized fee at month 12 run-rate | $5.7K | $14.9K | $35.8K | $81.0K | $173.0K |
| **Cumulative fees through year 1** | **$3.6K** | **$6.6K** | **$12.4K** | **$23.3K** | **$43.0K** |

Cumulative fees use the geometric sum: `monthly_fee_factor × $1M × ((1+g)^12 − 1) / g`.

### Sensitivity to Starting Anchor (End of Year 1)

The $1M starting active book in the trajectory above is illustrative — values are perfectly linear in the anchor, so larger starting books just scale outcomes proportionally:

**LP capital required, end of month 3**

| Starting anchor | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| $1M | $3.8K | $4.6K | $5.4K | $6.2K | $7.2K |
| $5M | $19.0K | $23.0K | $27.0K | $31.0K | $36.0K |
| $10M | $38.0K | $46.0K | $54.0K | $62.0K | $72.0K |

**LP capital required, end of month 6**

| Starting anchor | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| $1M | $5.1K | $7.9K | $11.8K | $17.1K | $24.1K |
| $5M | $25.5K | $39.5K | $59.0K | $85.5K | $120.5K |
| $10M | $51.0K | $79.0K | $118.0K | $171.0K | $241.0K |

**LP capital required, end of month 12**

| Starting anchor | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| $1M | $9.1K | $23.6K | $57.0K | $128.8K | $275.0K |
| $5M | $45.5K | $118.1K | $285.0K | $644.0K | $1.38M |
| $10M | $91.0K | $236.2K | $570.0K | $1.29M | $2.75M |

**LP capital trajectory — $1M starting active book at 50% MoM**

```mermaid
xychart-beta
    title "LP Capital Required ($K) — $1M start, 50% MoM"
    x-axis "Month" 1 --> 12
    y-axis "LP Capital ($K)" 0 --> 300
    line [3.2, 4.8, 7.2, 10.7, 16.1, 24.1, 36.2, 54.3, 81.5, 122.3, 183.4, 275.0]
```

**LP capital trajectory — $5M starting active book at 50% MoM**

```mermaid
xychart-beta
    title "LP Capital Required ($K) — $5M start, 50% MoM"
    x-axis "Month" 1 --> 12
    y-axis "LP Capital ($K)" 0 --> 1500
    line [16.0, 24.0, 35.8, 53.7, 80.5, 120.7, 181.1, 271.7, 407.5, 611.3, 916.9, 1375.3]
```

**Cumulative protocol fees, year 1**

| Starting anchor | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| $1M | $3.6K | $6.6K | $12.4K | $23.3K | $43.0K |
| $5M | $18.0K | $33.0K | $62.0K | $116.5K | $215.0K |
| $10M | $36.0K | $66.0K | $124.0K | $233.0K | $430.0K |

**Annualized protocol fees at month 12 run-rate**

(Forward-looking fee rate based on end-of-year-1 active book = `book_M12 × 0.2%`)

| Starting anchor | 10% MoM | 20% MoM | 30% MoM | 40% MoM | 50% MoM |
|---|---|---|---|---|---|
| $1M | $5.7K | $14.9K | $35.8K | $81.0K | $173.0K |
| $5M | $28.5K | $74.5K | $179.0K | $405.0K | $865.0K |
| $10M | $57.0K | $149.0K | $358.0K | $810.0K | $1.73M |

### Reading the Numbers

- **LP capital is a stock**, not cumulative — it's the deposit base needed *at that moment* to support the active book. LPs grow deposits in step with the book.
- **Cumulative fees are realistically modest** in year 1 because the protocol starts small. Year 2 sees compounding effects: at 50% MoM continuing, cumulative year-2 fees are ~50× year-1 fees (since active book ends year 2 ~130× the year-1 starting point).
- **Linear in starting anchor**: every value here scales 1:1 with the $1M starting active book. A $10M starting anchor → 10× all the numbers above (e.g., 50% MoM → $865M active book and $2.75M LP capital by month 12).

---

## Notes & Limitations

- Identical `baseRate` is assumed across Aave and Morpho USDC. Realistically the two oracles will diverge slightly; recalibrate per market if needed.
- ETH staking rate treated as a single oracle source. If multiple providers (Lido, RocketPool, Coinbase) are deployed as separate markets, capital and fees scale up by the multiple.
- `riskPremium` does *not* enter the LP collateral formula (it's part of buyer collateral only), so tenor-dependent CI widening doesn't affect LP capital numbers.
- Equal-demand split is a first-pass simplification. If demand tilts toward shorter tenors, total capital requirements drop further.
- All other carry-over assumptions from `lp_economics_summary.md` apply: continuous reinvestment, idle capital earns 0%, `utilFee` excluded.
- Protocol fee revenue is gross — does not net out infrastructure, oracle, or operational costs.
- MoM projections assume constant baseRate and prices. ETH price changes would shift dollar-denominated active book mechanically (proportional to spot).
- Buyer demand (not LP capacity) is the binding constraint at every volume shown.

## Disclaimer

This document is for informational purposes only and does not constitute investment advice or a solicitation. All figures are model-based projections that may differ materially from actual results; no yields are guaranteed. Confidential — not for redistribution without permission.
