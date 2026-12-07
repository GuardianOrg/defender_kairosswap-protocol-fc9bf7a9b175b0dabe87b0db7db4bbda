# LP Economics — 90d Aave USDC Market

*Source: [03_naive_empirical_expanding.ipynb](03_naive_empirical_expanding.ipynb)*

## 1. What This Document Covers

| | |
|---|---|
| **Market** | KairosSwap, 90-day Aave USDC interest rate swap |
| **Question** | If we deploy this market with the rate model from notebook 03, what does an LP actually earn, and when does the buyer get liquidated? |
| **Output** | Expected return matrices and liquidation thresholds across `leverageMultiplier` × `utilization` |

## 2. Glossary

| Term | Meaning |
|---|---|
| **Variable / floating rate** | The Aave USDC variable borrow APY — the underlying we're swapping on |
| **baseRate** | Model's point forecast of the average floating rate over the next 90 days (held flat from current spot, capped at IRM kink, converted to APY) |
| **Realized TWAR** | The actual time-weighted average rate that ended up materializing over a 90d window |
| **e_med** | Median of historical (predicted − realized) errors — used to bias-correct the forecast |
| **riskPremium** | Half of the empirical CI90 width at the chosen tenor — how much we charge per side to compensate for forecast uncertainty (applied symmetrically around the bias-corrected midpoint) |
| **swapRate** | Fixed rate at which a buyer enters a swap |
| **BUY_FLOATING** | Buyer pays floating, receives fixed (typical "lock in fixed cost" hedger) |
| **BUY_FIXED** | Buyer pays fixed, receives floating (speculator betting rates rise) |
| **leverageMultiplier (M)** | Protocol parameter (WAD). `1e18 = 1x`, `2e18 = 2x`, etc. Higher M → less LP collateral required per unit of notional → higher leverage |
| **Utilization (u)** | Fraction of LP capital actively backing live swaps. Idle capital earns 0 |
| **ROC** | Return on capital (annualized) earned by an LP |

## 3. Inputs From the Rate Model

| Input | Value | Source |
|---|---|---|
| Tenor | 90 days (T = 0.247 yr) | Market spec |
| baseRate (raw, capped APY) | 5.50% | Spot APY held flat, capped at IRM kink |
| Median error (`e_med`) | +10bp | Walk-forward error distribution |
| baseRate (bias-corrected) | 5.40% | = raw − `e_med` |
| `riskPremium` | 1.15pp | Half of empirical CI90 width at 90d (= 2.30pp / 2) |

## 4. How the LP Quotes a Swap

| Side | Buyer pays | Buyer receives | LP quote (swapRate) |
|---|---|---|---|
| **BUY_FLOATING** | floating | fixed | 5.40% + 1.15% = **6.55%** |
| **BUY_FIXED** | fixed | floating | 5.40% − 1.15% = **4.25%** |

| Metric | Value |
|---|---|
| Bid-ask spread (annualized) | 2.30 percentage points |
| Spread over 90d (% of notional) | 0.57% |
| LP earns this spread deterministically when book is **balanced** (equal flow on both sides) | |

## 5. When Does the Buyer Get Liquidated?

**Rule**: Liquidation triggers when accrued obligation ≥ buyer collateral.
**At full tenor**: liquidation when realized TWAR ≥ `swapRate × (1 + 1/M)`.

| `leverageMultiplier` | Required realized TWAR | × swapRate | Compare to history |
|---|---|---|---|
| 100% (1x) | 13.10% | 2.0× | Never observed in Aave USDC 90d TWAR |
| 200% (2x) | 9.83% | 1.5× | Never observed |
| 300% (3x) | 8.73% | 1.33× | Beyond 99% CI |
| 400% (4x) | 8.19% | 1.25× | Beyond 99% CI; possible in extreme stress |

| Scenario | Risk to buyer |
|---|---|
| Realized inside 90% CI | **Zero** liquidation risk at any M (swapRate = CI upper edge) |
| Realized in 5% upper tail | Liquidation possible at M ≥ 5x |
| Stress regime (e.g., USDC depeg) | Liquidation possible at M ≥ 3x |

## 6. LP Expected Annual Return on Capital

**Formula**: `ROC = u × M × 86.2%`
where `86.2% = (riskPremium / baseRate) × (1 / T) = (1.15 / 5.40) × (365 / 90)`

**Plain English**: per-swap LP economics, annualized.

| Term | What it represents |
|---|---|
| `riskPremium / baseRate` | LP's profit per dollar of collateral on a single swap (premium earned ÷ collateral required) |
| `× (1 / T)` | Annualization — a 90d swap recycles ~4.06 times per year |
| `× M` | Leverage on LP collateral — higher `M` means less collateral per unit of notional, so the same premium earns on a larger active book |
| `× u` | Utilization — only the active fraction of LP capital is earning; idle capital earns 0% |

| `M` (leverage) ↓ \ `u` (utilization) → | 10% | 25% | 50% | 75% | 90% |
|---|---|---|---|---|---|
| **100% (1x)** | 8.6% | 21.6% | 43.1% | 64.7% | 77.6% |
| **200% (2x)** | 17.2% | 43.1% | 86.2% | 129.3% | 155.2% |
| **300% (3x)** | 25.9% | 64.7% | 129.3% | 194.0% | 232.7% |
| **400% (4x)** | 34.5% | 86.2% | 172.4% | 258.6% | 310.3% |

| What this assumes | |
|---|---|
| Realized rate lands at the model's bias-corrected median forecast | |
| LP allocates to one market and one direction (no balanced-pair hedging) | |
| Continuous reinvestment across consecutive 90d swaps | |
| Idle capital earns 0% (no fallback yield) | |
| **`utilFee` is excluded** — buyers also pay a utilization-dependent fee that flows to LPs; including it would **increase** ROC (especially at higher utilization where the fee scales up) | |

| What this does NOT depend on | |
|---|---|
| **LP pool share %** | Every LP earns the same ROC; share only changes absolute dollar PnL |
| **Notional size of individual swaps** | ROC is per dollar of LP capital |

## 7. LP Downside — Stress Scenario

If realized TWAR comes in at **7.5%** (well beyond 99% CI, comparable to USDC stress events):

**Formula**: `Loss / Capital = M × (realized − swapRate) × T / (baseRate × T) = M × 17.6%`

| `M` | LP capital lost in 90d |
|---|---|
| 1x | 17.6% |
| 2x | 35.2% |
| 3x | 52.8% |
| 4x | **70.4%** |

> Same leverage that scales upside also scales downside — the asymmetry is what determines whether a given M is acceptable.

## 8. Realistic Utilization Bands

| Protocol stage | Expected utilization | Why |
|---|---|---|
| Launch (months 1–6) | 10–30% | LP supply typically outpaces trader demand |
| Active growth (year 1–2) | 30–60% | Marketing, integrations bring traders |
| Mature steady state | 60–85% | Pendle-comparable |
| Practical ceiling | ~90% | Quadratic `utilFee` past the kink point makes further utilization economically prohibitive for buyers |

| Why utilization > 90% is unlikely | |
|---|---|
| Each market has a `kinkUtilization` threshold (e.g., 70%) | |
| Below the kink: `utilFee` scales linearly with utilization (cheap for buyers) | |
| Above the kink: `utilFee` scales **quadratically** up to `maxKinkFeeWad` (rapidly expensive) | |
| Result: high-utilization swaps become uneconomical for buyers, naturally capping `u` near the kink | |
| LP capacity for new swap entries is preserved by this self-limiting mechanism | |

## 9. Practical ROC Estimates (Realistic Cells)

| Scenario | Utilization | M | Expected APY |
|---|---|---|---|
| Conservative LP, early protocol | 25% | 1x | **21.6%** |
| Moderate LP, early protocol | 25% | 2x | **43.1%** |
| Conservative LP, mature | 50% | 1x | **43.1%** |
| Moderate LP, mature | 50% | 2x | **86.2%** |
| Aggressive LP, mature | 75% | 4x | **258.6%** |

## 10. Pool Capital Required to Support Annual Volume

**Assumption**: Annual volume = gross notional traded over a year, with swaps continuously rolled (90d swap settles → new swap immediately opens). Average active notional at any moment = `annual_volume × (90/365)`.

**Formula**: `Pool capital = annual_volume × (90/365) × baseRate × (90/365) / M = annual_volume × 0.329% / M`
(uses bias-corrected `baseRate = 5.40%`)

### Minimum pool capital — assumes 100% utilization

| Annual Volume | M = 1x | M = 2x | M = 3x | M = 4x |
|---|---|---|---|---|
| **$5M** | $16.4K | $8.2K | $5.5K | $4.1K |
| **$10M** | $32.9K | $16.4K | $11.0K | $8.2K |
| **$25M** | $82.2K | $41.1K | $27.4K | $20.5K |
| **$100M** | $328.8K | $164.4K | $109.6K | $82.2K |

### Realistic pool capital — assumes 50% utilization

| Annual Volume | M = 1x | M = 2x | M = 3x | M = 4x |
|---|---|---|---|---|
| **$5M** | $32.9K | $16.4K | $11.0K | $8.2K |
| **$10M** | $65.8K | $32.9K | $21.9K | $16.4K |
| **$25M** | $164.4K | $82.2K | $54.8K | $41.1K |
| **$100M** | $657.5K | $328.8K | $219.2K | $164.4K |

### What this means

| Insight | |
|---|---|
| Even at $100M annual volume and conservative `M = 1x`, pool needs only ~$330K minimum capital | |
| At `M = 2x` (recommended default), $100M annual volume needs ~$165K minimum (~$330K at 50% util) | |
| LP capital efficiency is high because each $1 of LP collateral backs ~$75 of notional (at M=1) | |
| **Constraint is buyer demand, not LP capacity** — capital requirements are modest at every scale shown | |
| For perspective: $100M annual volume at 50% utilization, M=2x → $329K pool earning ~$284K/year (86% APY) | |

## 11. ROC Equilibrium Dynamics

LP yields self-adjust through capital supply: high ROC attracts deposits → utilization drops → ROC compresses. Low ROC drives withdrawals → utilization rises → ROC recovers.

### How ROC scales with liquidity (constant trader demand of $50K LP collateral)

| Pool size | Utilization | ROC at M = 2x |
|---|---|---|
| $100K | 50% | 86.2% APY |
| $200K | 25% | 43.1% APY |
| $500K | 10% | 17.2% APY |
| $1M | 5% | 8.6% APY |
| $5M | 1% | 1.7% APY |

ROC compresses linearly with pool size when demand is fixed.

### What sets the equilibrium

| Component | Value source |
|---|---|
| **Floor**: next-best DeFi yield (e.g., Aave USDC supply ≈ 3–5%) | Below this, LPs withdraw to earn risk-free elsewhere |
| **+ Risk premium for LP-specific risks** | CI tail loss exposure, smart contract risk, illiquidity vs. spot lending |
| **= Equilibrium ROC** | Pool size auto-adjusts to hit this band |

### Real-world adjustments to the equilibrium model

| Wrinkle | Effect |
|---|---|
| Demand grows with liquidity (better pricing → more traders) | ROC compression less than 1:1 with capital influx |
| Token incentives (rewards on top of native ROC) | Boost effective ROC short-term; distort equilibrium |
| Withdrawal locks / cooldowns | Slow capital outflow; ROC stays compressed longer |
| LP risk tolerance varies | Equilibrium isn't a single point but a band |

### Implications for KairosSwap stages

| Stage | Dynamic |
|---|---|
| Early protocol (small pool, modest demand) | High ROC sustains because capital base is small relative to demand |
| Demand outpaces deposits | ROC stays elevated → signal to deposit more or raise `leverageMultiplier` |
| Deposits outpace demand | ROC drops → signal to throttle deposits or boost demand (incentives, marketing, integrations) |
| Steady state | ROC settles near `(DeFi base yield + LP risk premium)` |

> **Caveat**: Section 6's high-ROC cells (e.g., 310% APY at M=4x, u=90%) are sustainable **only** if demand keeps pace with deposits. Realistically these are early-stage / temporary states, not steady equilibria.

## 12. Recommended Default Settings

| Parameter | Recommendation | Why |
|---|---|---|
| `leverageMultiplier` | **200% (2x)** | Buyer liquidation only above 9.83% TWAR (never observed); ~86% APY at 50% utilization |
| Quote midpoint | bias-corrected baseRate (`raw − e_med`) | Removes systematic forecast bias |
| Quote bounds | midpoint ± half of empirical CI90 width | Equal protection on both sides; in-sample 90d coverage = 100% |
| baseRate update cadence | Daily | Slow-moving statistical quantity |
| riskPremium update cadence | Every 15 min | Can scale with volatility, inventory, stress |
| Solvency threshold to test | LP solvent at 9.83% TWAR for 90d | Covers historical Aave USDC stress at M = 2x |

## 13. Five Things to Remember

| # | |
|---|---|
| 1 | **ROC is linear in M and u** — doubling either doubles return |
| 2 | **LP share % does not affect ROC** — only absolute PnL |
| 3 | **Buyer never liquidated inside 90% CI** — by construction |
| 4 | **High M leverages tail losses** — 4x means 70%+ capital loss in stress |
| 5 | **Balanced book earns 2.30pp deterministically** — directional risk only with one-sided flow |
