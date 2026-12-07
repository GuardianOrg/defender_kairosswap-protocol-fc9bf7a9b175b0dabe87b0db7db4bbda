# Cost of Manipulation — `MorphoBaseRateV1`

> Quantifies the attacker cost to materially move the `MorphoBaseRateV1` oracle output (swept over Morpho-market free liquidity), then carries it through to profitability and a concrete defense. **§2–6** establish the cost floor; **§7** nets that cost against the KairosSwap payoff to derive attacker profit, ROC, and the break-even/liquidity thresholds; **§8** lists the open calibration inputs; **§9** specifies the adaptive risk-premium ratchet and how it pairs with LP-side pool-sizing (the implementable stand-in for a notional cap). Empirical flee-elasticity, multi-market campaigns, and collateral-price risk (§8) remain open for a follow-up.

## 1. Scope and setup

### 1.1 KairosSwap market params (fixed)

Markets analyzed are the standard 30d / 60d / 90d USDC pairs:

| Param | 30d | 60d | 90d |
|---|---|---|---|
| `swapTerm` | 30 days | 60 days | 90 days |
| `leverageMultiplier` | 3.5× | 2.5× | 2.0× |
| `utilFeeSlopeWad` | 1% | 1% | 1% |
| `kinkUtilization` | 85% | 85% | 85% |
| `maxKinkFeeWad` | 20% | 20% | 20% |
| `earlyExitFee` | 25% | 25% | 25% |
| `liquidationIncentive` | 2% | 2% | 2% |

Oracle-side fixed values (from [`MorphoBaseRateV1.sol`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/MorphoBaseRateV1.sol)):

| Constant | Value | Source |
|---|---|---|
| `twarWindowSec` | 86,400 (24h) | construction param, v1 default |
| `LAMBDA_PER_SECOND_WAD` | `50e18 / 365 days` | line 101 — Morpho `ConstantsLib.ADJUSTMENT_SPEED` |
| `CURVE_STEEPNESS` | 4 | line 105 — Morpho `ConstantsLib.CURVE_STEEPNESS` |

Resulting tenor weights `w(T) = (1 − exp(−λT)) / (λT)`:

| Tenor T | λT | `w(T)` | `1 − w(T)` |
|---|---|---|---|
| 30d | 4.11 | 0.239 | 0.761 |
| 60d | 8.22 | 0.122 | 0.878 |
| 90d | 12.33 | 0.081 | 0.919 |

### 1.2 Morpho-side variables

**Sweep dimension** (v1 of this analysis):

- **Free liquidity `L`** = `totalSupplyAssets − totalBorrowAssets`. Range: $1M → $1B.

**Held constant (with sensitivity notes):**

- **`rateAtTarget`** baseline = **5% APY**. Typical for USDC stable markets on Morpho. Sensitivity: attack cost scales sub-linearly with `rateAtTarget` (higher baseline → bigger absolute cost per pp manipulation, but also bigger downstream impact, so break-even is roughly invariant).
- **Target utilization** = **90%**. Morpho's standard. Implies total supply `≈ 10 · L` and existing borrow book `≈ 9 · L` at equilibrium.
- **`CURVE_STEEPNESS`** = 4 → max borrow rate at `err = 1` is `4 · rateAtTarget = 20% APY`.
- **Attacker alt yield** = **5% APY**. Risk-free USDC yield the attacker forgoes on borrowed funds.
- **`MIN_RATE_AT_TARGET` / `MAX_RATE_AT_TARGET`** ignored — neither binds within this sweep range.
- **Starting state = equilibrium.** The market is assumed to begin with the current borrow rate ≈ `apyAtTarget` (utilization at the 90% target, so realized `spotIdx ≈ apyAtTarget`). This fixes both the spike **headroom** (5% → `4 · rateAtTarget` = 20%, hence the +15pp `Δr`) and the baseline carry rate. Starting off-equilibrium shifts the numbers — see the sensitivity note in §5.

### 1.3 Borrower-flee model

Two models reported side-by-side, bounding the realistic range:

- **Static** — existing borrowers don't react to the rate spike. Attacker position = `L`, sustained. Optimistic lower bound on attacker cost.
- **Elastic** — existing borrowers repay linearly over the attack duration. For 24h attacks, **50% of the pre-existing borrow book repays**. For multi-day attacks, **75% repays by end-of-attack**. Attacker must absorb every repaid dollar to keep utilization pinned at 100%, so attacker position grows over time. Conservative upper bound.

Borrower-flee elasticity is the largest single source of uncertainty in these numbers. The static/elastic gap is ~3.3× for 24h attacks and ~4–5× for multi-day attacks.

### 1.4 Attack model

The cumulative borrow index `liveIdx / historicalIdx` over the 24h TWAR window is what drives `spotIdx`. As established in the design review:

- **Pure Morpho flash loans don't impact `spotIdx`** — flash loans operate at the token-balance level, not market accounting, so they don't change `totalBorrowAssets` / `totalBorrowShares`.
- **Same-tx supply withdraw / re-supply doesn't work either** — Morpho's `_accrueInterest` fires on every state change, resetting `lastUpdate` and zeroing the projection elapsed window.
- **Sustained borrowing is the only path** — the attacker has to actually borrow and pay real interest over real time.

So the attacker's lever is: borrow up to `L` (and absorb any flee), pin utilization at ~100%, and hold for some duration `t`. The borrow rate during the attack is `rateAtTarget · CURVE_STEEPNESS = 20% APY`.

### 1.5 Capital requirement (collateral) vs. carry cost

The cost tables below report **carry cost** — the net interest drain `(r_borrow − y_alt) · position · t`. That is the P&L the attack burns, but it is *not* the capital an attacker must bring. Because flash loans and same-tx supply churn don't move either oracle input (§1.4), the attacker has to take a real, collateralized Morpho borrow:

- To borrow `position` USDC, the attacker must post collateral worth `position / LLTV`. The canonical Morpho Blue cbBTC/USDC market on Base runs **LLTV = 86%**, so collateral ≈ `1.16 · position` of cbBTC. This is a **floor** — a real attacker posts 15–30% more to survive interest accrual without being liquidated mid-attack.
- The borrowed USDC is *not* spent — the attacker parks it at `y_alt`, so it is offset by the borrow liability. **Net new capital the attacker must fund ≈ the collateral**, not the borrowed principal.
- In the elastic model the attacker keeps absorbing fleeing borrowers, so the **peak** borrow position (and hence peak collateral) is far larger than the initial free liquidity: `5.5 · L` for a 24h attack (50% of the ~9L book flees) and `7.75 · L` for a multi-day attack (75% flees). The "elastic peak" collateral columns below use peak position.

This collateral is the real gate: it is order-of-`L` to several-times-`L`, must be sourced in a single volatile asset (cbBTC), and sits exposed to collateral-price drawdown and liquidation risk for the entire attack window — none of which the carry-cost number captures.

## 2. Attack 1 — `spotIdx` push (24h TWAR)

### 2.1 Cost model

**Static** — attacker position constant at `L` for duration `t` (hours within the 24h window):

```
Cost_static(t, L) = L · (r_borrow − y_alt) · t / YEAR_HOURS
                  = L · 0.15 · t / 8760
```

**Elastic** — flee absorbed linearly. At time `τ`, attacker position is `L · (1 + 0.1875·τ)` (derived from 50% of `9L` book repaying over 24h):

```
Cost_elastic(t, L) = (r_borrow − y_alt) · ∫₀ᵗ L·(1 + 0.1875·τ) dτ / YEAR_HOURS
                   = 0.15 · L · (t + 0.0938·t²) / 8760
```

For full 24h attack: `Cost_static = L · 4.11e-4`, `Cost_elastic = L · 1.34e-3` (≈ 3.3× the static cost).

### 2.2 `spotIdx` shift achieved

`spotIdx` shift is **independent of `L`** — it depends only on the duration `t` of the rate spike within the 24h window:

```
Δ spotIdx ≈ (r_attack − r_baseline) · t / 24h
          = 15pp · t / 24h
```

| Attack duration `t` | Δ spotIdx |
|---|---|
| 1 hour | +0.63pp |
| 6 hours | +3.75pp |
| 12 hours | +7.50pp |
| 24 hours (full window) | +15.00pp |

### 2.3 Cost-of-manipulation table (24h sustained, Δ spotIdx = +15pp)

| Free liquidity `L` | Static cost | Elastic cost (50% flee) | Cost as % of L | Collateral req. (static / elastic peak) |
|---|---|---|---|---|
| $1M | $411 | $1,336 | 0.04% / 0.13% | $1.16M / $6.40M |
| $5M | $2,055 | $6,678 | 0.04% / 0.13% | $5.81M / $32.0M |
| $10M | $4,110 | $13,356 | 0.04% / 0.13% | $11.6M / $64.0M |
| $25M | $10,274 | $33,390 | 0.04% / 0.13% | $29.1M / $159.9M |
| $50M | $20,548 | $66,781 | 0.04% / 0.13% | $58.1M / $319.8M |
| $100M | $41,096 | $133,562 | 0.04% / 0.13% | $116.3M / $639.5M |
| $250M | $102,740 | $333,904 | 0.04% / 0.13% | $290.7M / $1.60B |
| $500M | $205,479 | $667,808 | 0.04% / 0.13% | $581.4M / $3.20B |
| $1B | $410,959 | $1,335,616 | 0.04% / 0.13% | $1.16B / $6.40B |

**Key observation:** cost scales linearly with `L` while `spotIdx` shift is L-invariant. The cost-per-pp-of-`spotIdx`-shift is `L · 0.04% / 15pp` static (~$2.74/pp per $1M of `L`) or `L · 0.13% / 15pp` elastic (~$8.90/pp per $1M of `L`).

### 2.4 Base-rate impact per tenor (24h sustained attack)

Final base-rate shift = `w(T) · Δ spotIdx`, subject to clamp `[apyAtTarget/4, apyAtTarget·4]` = `[1.28%, 20.5%]` (with baseline apyAtTarget = 5.13%).

| Tenor | `w(T)` | Unclamped Δ baseRate | Final Δ baseRate (after clamp) |
|---|---|---|---|
| 30d | 0.239 | +3.59pp | +3.59pp |
| 60d | 0.122 | +1.83pp | +1.83pp |
| 90d | 0.081 | +1.22pp | +1.22pp |

(Clamp is inactive at this attack magnitude — baseline 5.13% + 3.59pp = 8.72%, well below the 20.5% ceiling.)

### 2.5 Partial-duration cost matrix (elastic model)

For ranges shorter than 24h, costs and shifts both scale (roughly) linearly with duration. Elastic-model costs for the example $27.6M / $268M market state:

| Duration | Cost (elastic) | Δ spotIdx | Δ 30d baseRate | Δ 60d baseRate | Δ 90d baseRate |
|---|---|---|---|---|---|
| 1 hr | $1,610 | +0.63pp | +0.15pp | +0.08pp | +0.05pp |
| 6 hr | $11,600 | +3.75pp | +0.90pp | +0.46pp | +0.30pp |
| 12 hr | $26,100 | +7.50pp | +1.79pp | +0.92pp | +0.61pp |
| 24 hr | $36,900 | +15.00pp | +3.59pp | +1.83pp | +1.22pp |

## 3. Attack 2 — `rateAtTarget` drift (multi-day)

### 3.1 Cost model

To shift `rateAtTarget` by factor `k`, attacker must sustain `err = 1` for:

```
t_days = ln(k) · 365 / ADJUSTMENT_SPEED = ln(k) · 365 / 50
```

| Target `k` | Days at max err | Final `rateAtTarget` | Final `apyAtTarget` |
|---|---|---|---|
| 1.10× | 0.70 | 5.50% | 5.65% |
| 1.50× | 2.96 | 7.50% | 7.79% |
| 2.00× | 5.06 | 10.00% | 10.52% |
| 3.00× | 8.02 | 15.00% | 16.18% |

During the attack, `rateAtTarget` grows continuously; **average** `rateAtTarget` over the attack = `r0 · (k − 1) / ln(k)`. Borrow rate = `4 ·` instantaneous `rateAtTarget`:

| `k` | Avg `rateAtTarget` | Avg borrow rate paid |
|---|---|---|
| 1.5× | 6.17% | 24.66% |
| 2.0× | 7.21% | 28.85% |
| 3.0× | 9.10% | 36.41% |

Elastic flee assumption for multi-day attacks: **75% of book repays by end-of-attack**, linearly. Average attacker position = `L · (1 + 3.375·(t_days/duration)²/2)`… in practice the time-averaged position over the full attack is `~4.4 · L` for `k=2`, similar magnitude for nearby `k`.

### 3.2 Cost-of-manipulation table (`rateAtTarget` → 2.0×)

Achieves Δ `apyAtTarget` = **+5.39pp** and shifts the clamp ceiling from 20.5% → 42.1%.

| Free liquidity `L` | Static cost | Elastic cost (75% flee) | Cost-per-pp Δ apyAtTarget (elastic) | Collateral req. (static / elastic peak) |
|---|---|---|---|---|
| $1M | $3,309 | $14,500 | $2,690 / pp | $1.16M / $9.01M |
| $5M | $16,547 | $72,500 | $13,450 / pp | $5.81M / $45.1M |
| $10M | $33,094 | $145,000 | $26,900 / pp | $11.6M / $90.1M |
| $25M | $82,735 | $362,500 | $67,250 / pp | $29.1M / $225.3M |
| $50M | $165,470 | $725,000 | $134,500 / pp | $58.1M / $450.7M |
| $100M | $330,941 | $1,450,000 | $269,000 / pp | $116.3M / $901.3M |
| $250M | $827,353 | $3,625,000 | $672,500 / pp | $290.7M / $2.25B |
| $500M | $1,654,706 | $7,250,000 | $1,345,000 / pp | $581.4M / $4.51B |
| $1B | $3,309,411 | $14,500,000 | $2,690,000 / pp | $1.16B / $9.01B |

### 3.3 Cost-of-manipulation table (`rateAtTarget` → 1.5×)

Achieves Δ `apyAtTarget` = **+2.66pp**.

| Free liquidity `L` | Static cost | Elastic cost (75% flee) | Collateral req. (static / elastic peak) |
|---|---|---|---|
| $1M | $1,500 | $5,650 | $1.16M / $9.01M |
| $10M | $15,000 | $56,500 | $11.6M / $90.1M |
| $100M | $150,000 | $565,000 | $116.3M / $901.3M |
| $1B | $1,500,000 | $5,650,000 | $1.16B / $9.01B |

### 3.4 Base-rate impact per tenor

If only `rateAtTarget` is attacked (no `spotIdx` push), `spotIdx` re-converges to the new equilibrium roughly within one TWAR window. Steady-state impact: Δ baseRate ≈ `(1 − w(T)) · Δ apyAtTarget` (assuming `spotIdx` has caught up to the new rate).

For `k = 2.0` (Δ apyAtTarget = +5.39pp):

| Tenor | `(1 − w(T))` | Δ baseRate (steady-state) |
|---|---|---|
| 30d | 0.761 | **+4.10pp** |
| 60d | 0.878 | **+4.73pp** |
| 90d | 0.919 | **+4.95pp** |

**This is the inversion of the `spotIdx` attack profile** — `rateAtTarget` hits the long end harder, where `spotIdx` is almost weightless.

## 4. Combined / sequenced attack

The realistic worst case is sequencing both vectors:

1. **Days 0–5**: Run `rateAtTarget` attack to `k = 2.0`. Cost: per the table in §3.2. Output: Δ apyAtTarget = +5.39pp, clamp ceiling lifted from 20.5% to 42.1%.
2. **Day 5–6**: Final 24h max-util push at the new equilibrium. Cost: per the table in §2.3 (computed against the new `r_borrow ≈ 40%`, gap-to-yield ≈ 35% — 2.3× the standalone `spotIdx` cost).
3. Open BUY_FLOATING positions across 30d/60d/90d at the lifted curve.

Approximate combined cost:

| `L` | rateAtTarget cost (k=2, elastic) | spotIdx top-up cost (elastic, lifted rate) | **Total combined** | Collateral req. (elastic peak) |
|---|---|---|---|---|
| $10M | $145,000 | $30,700 | **$175,700** | $90.1M |
| $100M | $1,450,000 | $307,300 | **$1,757,300** | $901.3M |
| $1B | $14,500,000 | $3,072,800 | **$17,572,800** | $9.01B |

Combined-attack base-rate shift (Δ baseRate per tenor, vs. honest):

| Tenor | From `rateAtTarget` only | + `spotIdx` push (15pp) | **Total Δ baseRate** |
|---|---|---|---|
| 30d | +4.10pp | +3.59pp | **+7.69pp** |
| 60d | +4.73pp | +1.83pp | **+6.56pp** |
| 90d | +4.95pp | +1.22pp | **+6.17pp** |

Clamp ceiling at 42.1% — none of these are clipped.

## 5. Sensitivity summary

What materially changes these numbers:

| Variable | Sensitivity | Direction |
|---|---|---|
| **Free liquidity `L`** | Linear (1:1) | Cost scales with `L`; outcome shift is `L`-invariant |
| **Borrower flee fraction** | ~3.3× factor (24h), ~4–5× (multi-day) | Static is the floor, elastic is the ceiling |
| **Baseline `rateAtTarget`** | Sublinear (~0.7×) | Higher baseline → higher absolute attack cost but proportionally higher impact |
| **Target utilization** | Modest | Lower target → larger `r_borrow` at err=1 (steeper curve), but bigger book to absorb |
| **Attacker alt yield** | Linear in `(r_borrow − y_alt)` gap | Lower alt yield → higher net cost |
| **TWAR window** | Inversely linear for `spotIdx`; nil for `rateAtTarget` | Wider TWAR window proportionally raises `spotIdx` cost-per-pp |
| **`CURVE_STEEPNESS`** | Linear-ish | Higher steepness → bigger atomic rate kick, higher cost per hour but less time needed |
| **Starting borrow rate vs `apyAtTarget`** | Moderate — shifts headroom, carry, and starting gap | Market starting *above* target → less spike headroom (smaller achievable `Δspot`) but higher baseline carry and a baseRate already partly inflated; starting *below* target → more headroom but the attacker first climbs a negative `spotIdx − apyAtTarget` gap before generating edge. Held at equilibrium throughout §2–7 (§1.2). |
| **Activity cadence (`lastUpdate` gap)** | Negligible for active markets | Only affects sub-pp residual window |

## 6. Key observations

1. **The `spotIdx` attack is cheap in absolute terms**, especially for small markets. A $10M-free-liquidity Morpho market can be manipulated for **$4K (static) to $13K (elastic)** per 24h to achieve a +15pp `spotIdx` shift (→ +3.6pp on 30d baseRate). Most of this gap is borrower-flee assumptions.
2. **Cost scales linearly with free liquidity** because the attacker has to absorb all of it to pin utilization. `spotIdx` magnitude does NOT scale with `L` — only the dollar cost does. This means attacker break-even (notional-size-on-derivative ÷ liquidity) is **flat**: a $10M Morpho market and a $1B Morpho market both require comparable attacker-derivative-size-relative-to-Morpho-liquidity to be profitable.
3. **`rateAtTarget` attacks are 30–60× more expensive than `spotIdx` attacks** for comparable absolute impact, but hit tenors that `spotIdx` can't reach. They are the only economic path to manipulating the 90d quote.
4. **The combined sequenced attack is the realistic worst case.** Its cost is dominated by the `rateAtTarget` step (~88% of total), but achieves +6 to +8pp shifts across all tenors AND lifts the clamp ceiling.
5. **The `MorphoBaseRateV1` contract clamp (`[apyAtTarget/4, apyAtTarget·4]`) is inactive in all sub-attack and pure-`spotIdx`-attack scenarios examined.** It only activates if `spotIdx` is pushed beyond ~+13pp from baseline AND `rateAtTarget` has not been moved. Once `rateAtTarget` is part of the attack, the clamp moves with it and provides no defense.
6. **Carry cost understates the barrier — collateral capital is the real gate.** Because the only manipulation path is a real collateralized borrow (§1.5), an attacker against a market with free liquidity `L` must post `~1.16·L` (static) to `~6–9·L` (elastic, peak) of cbBTC collateral — three to four orders of magnitude above the carry cost. A $100M-free-liquidity market needs **$116M–$901M of collateral capital** tied up and exposed to cbBTC price/liquidation risk for the attack window, versus a carry cost of $41K–$1.45M. This capital requirement prices most small attackers out on its own; profitability is netted in §7 and the notional-cap + risk-premium defenses follow in §8–9 — they layer on top of the capital gate rather than carrying the whole defense.

## 7. Attacker profitability (no risk premium)

Cost-of-manipulation (§2–4) is only half the trade. The attacker pairs the manipulation with a leveraged KairosSwap position that monetizes the rate it created, then nets the two books. **Risk premium is zero throughout this section** (`riskPremiumOracle` returns 0). `utilFee` is *not* zeroed — it is the operative non-premium defense and is treated explicitly in §7.5.

KairosSwap settlement is linear and leverage-independent on the payoff side: a `BUY_FLOATING` position pays `N · (lockedFixed − realizedFloating) · T / YEAR` ([`SwapFormulas.calculateSwapPayment`](../packages/hardhat/contracts/lib/SwapFormulas.sol) / `calculateNetObligation`). Leverage only shrinks the *collateral* posted, not the payoff — so it makes the swap side more capital-efficient but doesn't change the rate arithmetic below.

**Reference-leg wiring (confirmed).** The market's `referenceRateOracle` is [`CumulativeIndexBorrowMorpho`](../packages/hardhat/contracts/oracles/cumulativeIndex/CumulativeIndexBorrowMorpho.sol) on the same cbBTC/USDC market — the floating leg realizes off the **same** Morpho borrow index whose 24h-trailing growth feeds the fixed leg's `spotIdx`. This does **not** let the attacker pay the spike back, because the two legs sample the index over **disjoint windows**: the fixed leg locks the *backward* 24h TWAR snapshot at entry, the floating leg realizes the *forward* index growth over `[entry, entry+T]`. The attacker opens the swap at the **end** of the 24h spike — when `spotIdx` is maximally inflated — and releases immediately, so the spike sits entirely before the term and never touches the floating leg (`ε_float ≈ 0`). The shared source *is* the vulnerability: a brief, cheap manipulation of the backward snapshot inflates a locked fixed rate that the honest forward floating never reimburses. The `w(T)` de-weighting of `spotIdx` at longer tenors is the built-in mitigation (and is why the 90d quote is far harder to move via `spotIdx` alone).

### 7.1 The two books

The attacker runs two simultaneous books:

**Book A — Morpho (the manipulation).** Borrow `position` USDC at `r_borrow`, park it at `y_alt`. This is the carry cost of §2–4. Net rate paid:

```
r_pay = r_borrow − y_alt = 20% − 5% = 15% APY          (baseline)
      = 40% − 5% = 35% APY                              (rateAtTarget lifted to 2×, combined attack)
```

charged on `position` (≈ `L`, more under flee) for the **attack duration** `t_attack` (1 day for the spotIdx attack).

**Book B — KairosSwap (the payoff).** The manipulation pushes `baseRate` UP, so the attacker opens **`BUY_FLOATING`** notional `N` — receives the inflated fixed leg, pays floating. The fixed leg locks at `baseRate_honest + Δ baseRate`; once the attack ends, realized floating reverts toward `baseRate_honest`. Net rate received:

```
r_recv = Δ baseRate − ε_float
```

charged on `N` for the **full swap term** `T` (30–90 days). `ε_float` is the floating-leg erosion: any elevated floating the attacker's own `BUY_FLOATING` pays *during* the spike. With the disjoint-window timing above (open at the spike's end, release immediately) **`ε_float ≈ 0`** — the spike never overlaps the term. It only becomes nonzero (`≈ Δ_spotIdx · t_overlap / T`) if the attacker irrationally lets the spike bleed into the term; the tables below take the rational `ε_float ≈ 0` case.

### 7.2 The rate the attacker pays vs. receives

This is the asymmetry that makes the attack work — a **time mismatch, not a rate mismatch.** Concrete numbers for the standalone 24h spotIdx attack (baseline `apyAtTarget = 5.13%`, 30d tenor):

| Leg | Direction | Rate | On | For |
|---|---|---|---|---|
| Morpho borrow | pays | 20.00% | `position` | 1 day |
| Alt yield (borrowed USDC parked) | receives | 5.00% | `position` | 1 day |
| **→ Morpho net** | **pays** | **15.00% APY** | `position` | **1 day** |
| Swap fixed leg (BUY_FLOATING receives) | receives | 5.13% + 3.59% = 8.72% | `N` | 30 days |
| Swap floating leg (BUY_FLOATING pays) | pays | ≈ 5.13% (honest forward; spike is pre-entry) | `N` | 30 days |
| **→ Swap net** | **receives** | **= 3.59pp APY** | `N` | **30 days** |

Per dollar of notional, normalized to the cash actually changing hands:

| | Net rate | Duration | $ per $1 of notional |
|---|---|---|---|
| **Pays** (Morpho carry, static) | 15.00% | 1 day | **0.041%** of `position` |
| **Receives** (30d swap) | 3.59pp | 30 days | **0.295%** of `N` |
| **Receives** (60d swap) | 1.83pp | 60 days | **0.301%** of `N` |
| **Receives** (90d swap) | 1.22pp | 90 days | **0.301%** of `N` |

The attacker pays a **high** rate (15%) for a **short** time (1 day) and receives a **low** rate (1–4pp) for a **long** time (30–90 days). The ~30× term-to-attack-duration ratio is the lever: a one-day carry buys a 30-day annuity. Per equal dollar, the swap side returns **~7×** what the manipulation costs.

### 7.3 Break-even notional

Profit ≥ 0 when Book B ≥ Book A:

```
N · Δ baseRate · T / YEAR  ≥  position · (r_borrow − y_alt) · t_attack / YEAR
```

Solving for break-even notional `N*` (with `ε_float ≈ 0`), and noting cost scales with `position ≈ L` while `Δ baseRate` is L-invariant, the **break-even notional-to-liquidity ratio is flat in L**:

```
N* / L = (r_pay · t_attack) / (Δ baseRate · T)
```

Standalone 24h spotIdx attack:

| Tenor | Δ baseRate | Δ baseRate · T/YEAR | **N\*/L (static)** | N\*/L (elastic, 3.3×) |
|---|---|---|---|---|
| 30d | 3.59pp | 0.295% | **0.14** | 0.46 |
| 60d | 1.83pp | 0.301% | **0.14** | 0.45 |
| 90d | 1.22pp | 0.301% | **0.14** | 0.45 |

**A single day of manipulation pays off once the attacker can open swap notional ≥ ~14% of the Morpho free liquidity** (static) or **~46%** (elastic). The ratio is tenor-invariant for a precise reason: the swap upside per notional is `w(T)·Δspot·T/YEAR`, and `w(T)·T = (1 − e^(−λT))/λ → 1/λ` once `λT ≫ 1` (it is: λT = 4.1 / 8.2 / 12.3 at 30/60/90d). So the per-notional upside collapses to `Δspot / (λ·YEAR) = Δspot / ADJUSTMENT_SPEED = 0.15 / 50 = 0.30%` — **independent of tenor.** The `w(T)` decay (less spot weight) and the `T/YEAR` annuity (longer accrual) exactly cancel in this regime. The cancellation breaks only for short tenors where `λT` is not ≫ 1 (e.g. 7d, `λT ≈ 0.96`): there `w(T)·T` is still rising, the per-notional edge is larger, and `N*` is correspondingly lower (see §9.5).

### 7.4 Worked profitability — $100M free liquidity, 30d, static

Morpho carry cost is fixed at **$41,096** (from §2.3) regardless of `N`. Swap upside = `N · 0.295%`:

| Swap notional `N` | `N/L` | Morpho cost | Swap upside (pre-utilFee) | **Net P&L (pre-utilFee)** |
|---|---|---|---|---|
| $14M | 0.14 | $41,096 | $41,295 | ≈ $0 (break-even) |
| $50M | 0.50 | $41,096 | $147,534 | **+$106,438** |
| $100M | 1.00 | $41,096 | $295,068 | **+$253,972** |
| $250M | 2.50 | $41,096 | $737,671 | **+$696,575** |

Above break-even, profit scales linearly with `N` and is bounded only by how much notional the attacker can open. **Nothing in the carry economics caps it** — that is what §7.5 and pool-sizing (§8 item 5) are for.

### 7.5 What actually stops it with risk premium = 0: utilFee

With `riskPremium = 0`, the only per-notional cost opposing the `Δ baseRate` edge is the utilization fee, charged on the swap at `N · utilFee · T / YEAR` (same shape as the upside). The net per-notional edge is:

```
edge = Δ baseRate − ū        (ū = average utilFee over the attacker's notional)
```

Two regimes:

- **`ū ≥ Δ baseRate`** → edge ≤ 0 and **no notional is profitable**, regardless of `N`. For the 30d quote this threshold is `ū ≥ 3.59pp`.
- **`ū < Δ baseRate`** → the attack profits for all `N ≥ N*`, and `N*` rises only modestly with `ū`.

`utilFee` is self-inflicted and convex: `utilFeeSlopeWad = 1%` linear up to the 85% kink, then quadratic to `maxKinkFeeWad = 20%` at 100%. A whale opening notional large enough to drive KairosSwap utilization deep past the kink pays an average fee that can exceed the 3.59pp edge — but **only if reaching `N* ≈ 0.14·L` actually pushes utilization there.** Since KairosSwap notional capacity (`pool · leverage · YEAR / (baseRate · T)`) is set by the LP pool and leverage, **independently of the Morpho liquidity `L` being manipulated**, a market that is large or lightly utilized lets the attacker clear `N*` while `ū` is still sub-1% — and the attack profits. This is the precise hook for pool-sizing (§8 item 5).

**`leverageMultiplier` tunes this defense (and only this one).** The swap payoff is leverage-independent, so leverage does not change attacker profit, `N*`, the min-pool threshold, or ROC (ROC's denominator is the Morpho collateral; the only leverage-scaled term — the attacker's swap-side collateral — is ~0.2% of `L` either way). What leverage *does* change is the utilFee bite: capacity `∝ leverage`, so **higher leverage means a given `N` consumes a smaller fraction of the pool → utilization rises less → utilFee bites later → weaker utilFee defense** (and lower leverage strengthens it). It trades capital efficiency for self-defense.

### 7.6 Combined / lifted-rate attack

For the combined attack (§4), `r_pay` rises to 35% and the carry is dominated by the multi-day `rateAtTarget` phase, so per-tenor break-even is higher — but the attacker amortizes one `rateAtTarget` campaign across **all three tenors at once** and the lifted clamp ceiling (42.1%) removes the cap. Using the §4 combined cost at `L = $100M` ($1.76M) and stacking equal notional across 30d/60d/90d:

```
N* (per tenor) = $1.76M / [(Δ₃₀·T₃₀ + Δ₆₀·T₆₀ + Δ₉₀·T₉₀)/YEAR]
              = $1.76M / 0.0323  ≈ $54M  ≈ 0.54·L per tenor  (≈ $163M total notional)
```

So the combined attack needs ~3–4× the notional-to-liquidity of the standalone spotIdx attack to break even, but it moves every tenor and defeats the clamp. The same utilFee/pool-sizing defense applies, scaled to the larger `N*`.

### 7.7 P&L summary

Everything in one place for the headline case — **standalone 24h spotIdx attack, 30d tenor, `riskPremium = 0`, `ε_float ≈ 0`.** The rate differential is L-invariant; the dollar figures scale linearly with `L`.

**Rate differential (constant across all `L`):**

| | Net rate | Notional | Duration | $ per $1 notional |
|---|---|---|---|---|
| Attacker **pays** (Morpho carry) | 15.00% APY | `position` | 1 day | 0.041% |
| Attacker **receives** (30d swap) | +3.59pp APY | `N` | 30 days | 0.295% |
| **Differential** | — | — | — | **swap returns ~7× the carry, per equal $** |

**Per-market economics (sweep over free liquidity `L`):**

| Free liquidity `L` | Manip. cost ＝ **min Kairos pool collateral** (static / elastic) | Morpho collateral req. (static / elastic peak) | Break-even notional `N*` (static / elastic) | Attacker profit at `N = L` (static / elastic) | ROC — campaign (static / elastic) | ROC — annualized, 1-day hold (static / elastic) |
|---|---|---|---|---|---|---|
| $1M | $411 / $1,336 | $1.16M / $6.40M | $139K / $460K | $2,540 / $1,615 | 0.22% / 0.025% | ~80% / ~9.2% |
| $10M | $4,110 / $13,356 | $11.6M / $64.0M | $1.39M / $4.60M | $25,397 / $16,151 | 0.22% / 0.025% | ~80% / ~9.2% |
| $100M | $41,096 / $133,562 | $116.3M / $639.5M | $13.9M / $46.0M | $253,972 / $161,506 | 0.22% / 0.025% | ~80% / ~9.2% |
| $1B | $410,959 / $1,335,616 | $1.16B / $6.40B | $139M / $460M | $2.54M / $1.62M | 0.22% / 0.025% | ~80% / ~9.2% |

**Profit column (column 5).** Attacker net P&L when opening BUY_FLOATING notional `N = L` (swap notional equal to the Morpho free liquidity): `profit = N · 0.295% − manip. cost`, pre-utilFee. Static uses the static cost, elastic uses the elastic cost — so elastic profit is *lower* (the attack costs more to mount, while the swap upside is unchanged). This is illustrative of one operating point; profit scales linearly with `N` above `N*`. It assumes the Kairos market is deep enough to *pay* the `N = L` winnings — pool collateral ≥ `N · Δ baseRate · T / YEAR ≈ 0.30%` of `L` (published available liquidity ≈ `1.44·L`), far above the min pool-collateral threshold in column 2. At `N = L` the attacker consumes ~69% of that liquidity, keeping utilization below the kink so utilFee stays small.

**Return on capital (columns 6–7).** Profit ÷ the capital the attacker must marshal — dominated by the **Morpho collateral** (column 3). The swap-side collateral to open `N = L` adds only ~0.2% of `L` (rate collateral) plus the refundable liquidation bounty, negligible against the order-of-`L` Morpho collateral, so deployed capital ≈ column 3. Both profit and collateral scale linearly with `L`, so **ROC is invariant in market size**. Two horizons:

- **Campaign ROC (column 6)** — raw profit ÷ capital over one attack: ~**0.22% (static)** / ~**0.025% (elastic)**. The sharpest statement of the attack's weakness — the trivial *carry cost* hides that the attacker must lock order-of-`L` to several-`L` of cbBTC to extract only ~0.25%-of-`L` of profit, and it *worsens* in the elastic case (more flee → more collateral).
- **Annualized @ 1-day hold (column 7)** — the dominant Morpho collateral is locked only ~1 day (just long enough to inflate the 24h `spotIdx` TWAR), then freed when the attacker repays and opens the swap. Annualizing that ~1-day lockup (`× 365`) gives ~**80% (static)** / ~**9.2% (elastic)**. This is a *capital-velocity ceiling*, not a realized return: it assumes the attacker sources a fresh, independent opportunity every day (different markets, or one that resets to honest baseline between hits) and ignores the one-time 30-day lag before swap payouts begin. Re-spiking the *same* market daily doesn't work — the baseline re-adjusts and `Δ baseRate → 0` — so realized annualized ROC sits well below this ceiling.

**Why 1 day, not 5+?** This table is the **standalone spotIdx attack**, which only moves the 24h trailing TWAR — a ~1-day borrow that never touches `rateAtTarget`. The 5–8-day hold belongs to the `rateAtTarget` drift / combined attack (§3, §4, §7.6), which locks the larger elastic-peak collateral for 5–8× longer to earn a bounded multiple of the profit — so its annualized ROC is *much worse*. The short-hold spotIdx attack is the capital-efficient one, hence the vector to defend.

**The Kairos liquidity threshold (column 2).** The attacker's BUY_FLOATING winnings are paid *out of the KairosSwap LP pool* — the LP is the counterparty. So the attack clears its cost only if the pool can hand back at least the manipulation cost, giving the clean identity **min Kairos pool collateral = manip. cost** (hence column 2 does double duty). Below that depth the pool physically cannot pay the spike back and the position settles underwater (capped via `collateralZeroed`), so the attack never recoups its carry. In notional terms — since the LP locks `notional · baseRate · T / (leverage · YEAR)` per swap — that minimum pool publishes ≈ `cost · leverage · YEAR / (baseRate · T)` of available BUY_FLOATING liquidity ≈ `1.4 · N*` (the headroom over `N*` is the payout buffer; for `L = $100M` that's a ~$20M-deep market backed by just ~$41K of pool collateral).

**Max profit and the utilFee ceiling.** Above the threshold the attacker extracts up to the whole pool: **max profit ≈ Kairos pool collateral − manip. cost.** But opening notional toward the full available liquidity drives Kairos utilization to the 85% kink, where utilFee ramps quadratically to 20%; once `ū ≥ Δ baseRate` (≈3.59pp, 30d) the marginal edge vanishes (§7.5). So realistic profit sits well below a full drain — the attacker opens only as much as keeps `ū < Δ baseRate`.

**How to read it / defensive corollary.** To profit the attacker must (1) post the **Morpho collateral** column to mount the spike — the real capital gate, order-of-`L` to several-`L` — (2) open notional above **`N*`**, and (3) find a Kairos market whose pool collateral exceeds the (trivial) **manip-cost** column. The swap-side collateral to open `N*` is negligible — `N*·baseRate·T/(leverage·YEAR) ≈ 0.03%` of `L` — so total attacker capital ≈ the Morpho collateral column. The corollary for KairosSwap: **a market is unprofitable to attack via this vector while its LP pool collateral stays below the manipulation cost of its backing Morpho market** — a *small* Kairos pool on a *deep* Morpho market is self-defending — **pool-sizing (§8 item 5) is exactly this lever** (keep `pool collateral` below `manip-cost(L)`), the implementable stand-in for an on-chain notional cap.

60d and 90d are within ~1% of these figures (`N*/L` and received-$-per-$ are both tenor-invariant); the combined/lifted attack (§7.6) multiplies `N*` by ~3–4× and the cost/collateral by the §3.2/§4 factors.

### 7.8 Which attacks are live at a given pool depth

Both vectors share the §7.7 gate — the attack only profits if the Kairos LP pool can pay out at least the manipulation cost (`min pool collateral ≈ manip cost`). The two vectors' costs differ by ~10× as a fraction of backing Morpho liquidity `L`, so a market's **pool depth** determines which attacks are even economically live:

| Kairos pool depth (vs backing `L`) | Fast spike (spotIdx) | Slow drag (rateAtTarget → 2×) |
|---|---|---|
| **< 0.04% of `L`** | dead (can't pay even the static cost) | dead |
| **0.04% – 0.13%** | live only at low flee (static) | dead |
| **0.13% – 0.33%** | **live** | dead |
| **0.33% – 1.45%** | **live** | live only at low flee (static) |
| **> 1.45% of `L`** | **live** | **live** |

(Thresholds = each vector's manip cost as a % of `L`: spike 0.04–0.13% from §2.3, slow drag 0.33–1.45% from §3.2; lower bound = static, upper = elastic.)

**Reading it:** the slow drag needs the Kairos pool to be **~10× deeper relative to `L`** than the fast spike before it even breaks even — and even then it is whale-only and capital-inefficient (~9·`L` collateral, multi-day, profit bounded by `pool − cost`). So for a Kairos pool kept **below ~0.3% of its backing Morpho liquidity**, only the fast spike is live (handled by the §9 spot ratchet); the slow drag is self-prohibited by cost. The external-reference long-end premium (§9.4) is insurance for the deep-pool regime above that line.

## 8. Open questions / inputs for the risk-premium step

Inputs for calibrating the risk premium to make attacks uneconomical. Item 1 is **now designed in §9** (the ratchet); items 2–6 remain genuinely open and need empirical data or a v2 model.

1. **Risk-premium sizing against §7 — designed in §9.** §7 shows that with `riskPremium = 0` the attack profits above `N*/L ≈ 0.14` (static spotIdx) unless `utilFee` alone clears the `Δ baseRate` edge. The premium adds directly to the per-notional cost (`edge = Δ baseRate − ū − riskPremium`), so calibration reduces to: pick `riskPremium` such that `riskPremium + ū(N*) ≥ Δ baseRate` at the largest `N` the market permits — jointly with pool-sizing (item 5). **§9 turns this into a concrete adaptive policy** (`riskPremium = w(T)·(spotIdx − apyAtTarget)⁺`, capped, plus a `rateAtTarget`-drift component).
2. **Realistic flee elasticity.** Static and elastic models bracket the cost by a factor of 3–5×. Empirical data from Aave/Morpho rate-shock events would tighten this. If unavailable, the elastic (conservative) numbers should drive risk-premium calibration.
3. **`rateAtTarget` baseline distribution.** This analysis assumes 5%. Real Morpho markets range from 2% to 12%. The risk premium probably needs to be a function of (or floor-tied-to) the actual `rateAtTarget`.
4. **Multi-market simultaneous attack.** An attacker running the same campaign against multiple Morpho markets simultaneously amortizes the `rateAtTarget` cost across more attacker notional. Worth modeling if KairosSwap will run several Morpho-backed markets.
5. **Pool-sizing (the implementable notional limit).** A per-position notional cap would be the cleanest hard ceiling, but it requires SwapCore changes — out of scope. The equivalent achievable today is **LP-side pool-sizing**: keep each Kairos pool's collateral below the §7.8 profitability threshold for its backing market (**≈0.3% of `L`** shuts out even the slow drag; the fast spike below that is handled by the §9 spot ratchet). This is the *same quantity* as a notional cap — §7.7 shows `min pool collateral = manip-cost(L)` — just enforced on the LP side (via `lpWhitelistEnabled`) rather than per-trade. Pair it with the risk premium (item 1 / §9), not in place of it.
6. **Collateral price / liquidation risk (the §1.5 cost the carry model omits).** The attacker must hold `~1.16·position` to `~9·L` of cbBTC collateral for the attack window (§1.5). Over a multi-day `rateAtTarget` campaign that is multi-day cbBTC price exposure plus liquidation risk as borrow interest erodes the health factor. This is a real expected cost not captured in §2–4 (which assume the collateral is recovered intact). v2 should add `E[cbBTC drawdown over t_attack] · collateral` and a liquidation-probability term — both of which *raise* the effective attack cost and loosen the pool-sizing / risk-premium needed.

## 9. Risk-premium ratchet

A concrete, adaptive risk-premium policy that operationalizes §7.5 and §8 item 1. The design principle is to **price the oracle's manipulation-risk exposure directly, not to detect intent** — the premium tracks the attacker's per-notional edge, which is a fair charge whether a spike is malicious or organic, and which self-relaxes when the spike clears.

### 9.1 Principle and Lambda spec: charge for the edge

The spotIdx-attack edge per notional *is* `w(T)·(spotIdx − apyAtTarget)⁺`, so the premium that exactly cancels it is `clamp( κ·w(T)·(spotIdx − apyAtTarget)⁺, floor, cap )`. In normal conditions `spotIdx ≈ apyAtTarget` (mean reversion), so it costs honest users ≈ 0; it scales automatically with `apyAtTarget`; and it tenor-caps itself.

This is the **complete Lambda computation** — run per market, every few minutes:

1. **`spotIdx`** (24h realized borrow rate). Read the Morpho borrow index now (`liveIdx = (totalBorrowAssets + 1)·1e27 / (totalBorrowShares + 1e6)`, projected forward — identical to `CumulativeIndexBorrowMorpho`), and the index stored from 24h ago (persist each reading in the DB):

   ```
   spotIdx = (liveIdx / idx_24h_ago) ^ 365 − 1          // 365 = YEAR / 24h
   ```

2. **`apyAtTarget`.** Read `rateAtTarget(marketId)` from the IRM (per-second WAD), then the contract's 3-term Taylor:

   ```
   ratePerYear  = rateAtTarget × 31_536_000             // × YEAR
   apyAtTarget  = ratePerYear + ratePerYear²/2 + ratePerYear³/6   // WAD
   ```

3. **Gap:** `gap = max(0, spotIdx − apyAtTarget)`

4. **Premium per tenor:**

   ```
   premium(T) = min( κ · w(T) · gap ,  w(T) · (CURVE_STEEPNESS − 1) · apyAtTarget )
              = min( 1.25 · w(T) · gap ,  3 · w(T) · apyAtTarget )
   ```
   `w(T)`: **30d = 0.239, 60d = 0.122, 90d = 0.081.** (If the wrapper takes one premium per market, write the 30d value — the largest.) Cap ≈ **3.7pp (30d) / 1.9pp (60d) / 1.3pp (90d)** at `apyAtTarget = 5.13%`.

5. **Write** `premium(T)` to the premium-oracle wrapper.

The ratchet up/decay-down is automatic — `premium` is a pure function of the current `gap`, so it rises when the gap opens and falls to ~0 when the spike ages out of the 24h window. No separate decay logic.

**Required on-chain companion (not in the Lambda):** the wrapper must reject a `risk_premium_rate` older than ~15 min and fall back to the cap `w(T)·(CURVE_STEEPNESS−1)·apyAtTarget` (computable on-chain from `apyAtTarget`). Otherwise a stale/dead Lambda leaves the oracle undefended — fail safe (over-charge), never fail cheap. Full fail-safe rationale in §9.6.

(Computing this on-chain in the wrapper instead of the Lambda would remove the latency gap entirely, but `spotIdx` isn't exposed as a public view today; the Lambda recomputes it from the Morpho index per step 1.)

### 9.2 Why key on the spot-gap, not raw utilization

Keying the ratchet on `(spotIdx − apyAtTarget)` rather than instantaneous Morpho utilization fixes two problems:

1. **Timing hole.** `spotIdx` is a 24h trailing TWAR. The attacker opens the swap *after* releasing the spike, when utilization is already back to normal but `spotIdx` (and thus `baseRate`) stays inflated for up to 24h more. A utilization-keyed ratchet relaxes too early and misses the entry moment. The gap-keyed premium stays elevated for exactly as long as the oracle is still affected — **the decay is automatic**: as the spike ages out of the trailing window, the gap closes and the premium falls to floor. No explicit decay rule needed; recompute each update and it tracks the gap.
2. **One variable, not two.** `(spotIdx − apyAtTarget)` already integrates magnitude × duration (it *is* the realized window growth). A `utilization × duration` bucket is just a coarser estimate of the same integral.

The gap closes one of two ways, both handled correctly: an attack spike rolls out of the 24h window, or a genuine rate rise persists and `apyAtTarget` climbs to meet it (the IRM adjusting `rateAtTarget`). Either way → gap ≈ 0 → premium → floor.

### 9.3 Discrete ratchet (off-chain Lambda fallback)

If the premium is set off-chain from raw Morpho state (current `risk_premium_rate` architecture), use this schedule. Values are **target premium adders (pp) for the 30d tenor at 5% `rateAtTarget`**, derived from `w(30d)·Δr(band)·(duration/24h)` + buffer — monotone in both axes and capped:

| Morpho util band ↓ \ sustained duration → | <1h | 1–3h | 3–6h | 6–12h | 12–24h | >24h |
|---|---|---|---|---|---|---|
| **[target, 92%)** (Δr≈3pp) | 0 | 0.10 | 0.25 | 0.40 | 0.60 | 0.75 |
| **[92%, 97%)** (Δr≈8pp) | 0.10 | 0.25 | 0.50 | 1.00 | 1.75 | 2.25 |
| **[97%, 100%]** (Δr≈15pp) | 0.25 | 0.50 | 1.00 | 2.00 | 3.00 | **3.75 (cap)** |

Reserve the large adders for **high band + sustained duration** (top-right). A trigger-happy ratchet on short/mild states (e.g. +1.5% for a 1–3h event in the lowest band, which accrues only ~0.1pp of actual edge) would heavily over-tax *organic* demand spikes, which routinely poke utilization above target for a couple hours.

Mechanics:
- **Target, not accumulator:** `premium = max(decaying_current, target[state])`. Snaps up instantly, decays slowly.
- **Release / hysteresis:** decay only once `(spotIdx − apyAtTarget) < 1pp`, and hold the floor for ≥ one TWAR window (24h) after utilization normalizes so you don't release into the trailing-window tail. (Keying directly on the gap per §9.2 makes this automatic.)

### 9.4 Tenor scaling — and why the two vectors invert

The cap `cap_spot(T) = w(T)·(C−1)·apyAtTarget` falls with tenor because the blend weights spotIdx by `w(T)`, which shrinks as the horizon grows:

| Tenor | `w(T)` (spotIdx weight) | `1 − w(T)` (apyAtTarget weight) |
|---|---|---|
| 30d | 0.239 | 0.761 |
| 60d | 0.122 | 0.878 |
| 90d | 0.081 | 0.919 |

A transient spot spike mean-reverts at rate λ, so it barely affects a long-horizon average — the model *deliberately de-weights the manipulable spot signal at long tenors*. The spotIdx-attack baseRate move is `w(T)·ΔspotIdx`, so a +15pp spike yields **+3.59 / +1.83 / +1.22pp** at 30/60/90d → **longer tenors need less spot premium.**

**The `rateAtTarget` / long-end attack is the mirror image** and the spot-gap ratchet is *blind* to it: there, `spotIdx` and `apyAtTarget` rise together, so `(spotIdx − apyAtTarget) ≈ 0` and §9.1–9.3 charge nothing — yet `baseRate` is inflated on the long end. Its edge is `(1 − w(T))·Δ apyAtTarget`, and `1 − w(T)` *grows* with tenor — so it hits 90d hardest. This needs a **second, separately-scaled component**, anchored to an **independent external reference** `R_ref` — the prevailing USDC borrow rate across venues the attacker isn't manipulating (other Morpho USDC markets, Aave, Compound) — *not* this market's own trailing average:

```
riskPremium_long(T) = κ · (1 − w(T)) · max(0, apyAtTarget − R_ref)
```

A trailing-average anchor (`apyAtTarget − apyAtTarget_trailingAvg`) is simpler but only detects *change*, so a drag slower than the lookback window evades it (the average creeps up with the manipulation). An external `R_ref` is a **level** anchor: however slowly `rateAtTarget` is dragged up, the moment it sits above the broad USDC rate the premium fires — to evade it the attacker would have to move *every* reference venue at once (the multi-market attack, §8 item 4). Cap scaled by `(1 − w(T))` so it rises with tenor. Total premium `= max(riskPremium_spot, riskPremium_long)` (or their sum for a conservative stance). The two vectors have inverted tenor profiles — which is exactly why one tenor-flat premium cannot cover both.

### 9.5 Scaling & backstops

- **Shortest tenor drives the cap.** The caps above assume 30d is the shortest market. Listing 7d/14d raises `w` to ~0.64/0.45 and the spot cap to ~9.6/6.7pp — recompute before listing.
- **Level-invariant on both vectors.** The spot component keys on `(spotIdx − apyAtTarget)` (gap vs the IRM target) and the long component on `(apyAtTarget − R_ref)` (vs an external reference) — both *levels*, both auto-scaling with the rate environment, so a 2% market and a 12% market each get a premium equal to their *actual* deviation (this fixes the §7.5 brittleness where a flat 3.5% under-covers a 10%-rate market), and **neither is evadable by slow manipulation** (the external `R_ref` closes the slow-drag hole a trailing-average anchor would leave — §9.4). The residual cost is overcharging a *genuinely* idiosyncratic market (high `spotIdx` or `rateAtTarget` vs peers for real supply/demand reasons) — acceptable under the intent-agnostic principle (a BUY_FLOATING really is locking an above-anchor rate). And below the §7.8 pool-depth thresholds the slow-drag vector is cost-prohibitive regardless, so the long component is mainly insurance for deep pools.
- **Pair with pool-sizing, not a notional cap.** A per-position notional cap (the cleanest hard ceiling) needs SwapCore changes — out of scope. The implementable hard backstops, both LP-/premium-side: (a) **pool-sizing** — keep each Kairos LP pool below the §7.8 profitability threshold for its backing market (via `lpWhitelistEnabled`); and (b) a **prohibitive-premium circuit breaker** — in extreme states (e.g. util >97% sustained >12h *and* gap >10pp) write a premium high enough that new buys are uneconomic / rejected against the buyer's `maxMarkup`, a hard halt achieved purely through the premium. Keep the **`MorphoBaseRateV1` clamp** as the on-chain floor.

### 9.6 Implementation: off-chain Lambda

The premium is computed off-chain by an AWS Lambda that reads Morpho state and writes `risk_premium_rate` into the premium-oracle wrapper SwapCore reads via `getRate()` at buy time. Moving the computation off-chain is acceptable but changes the threat model in specific ways that the implementation must address.

**Latency is tolerable for the spotIdx vector.** `spotIdx` is a 24h trailing TWAR, so it cannot jump — after `t` hours of spiking it has risen only ~`Δr·t/24`, building gradually over hours. A Lambda polling every few minutes ratchets up alongside it; the attacker cannot manufacture a high `spotIdx` faster than the Lambda observes it. The only staleness exposure is the most-recent update interval (e.g. 5 min out of a multi-hour build) — negligible incremental edge. Modest cadence suffices.

**The real risk is Lambda downtime, and it must fail safe.** If `risk_premium_rate` freezes at its last (possibly low) value during an outage, deploy gap, or crash, an attacker can spike and enter at a stale premium with no ratchet. Required mitigations:

- **On-chain freshness check.** The premium-oracle wrapper (or SwapCore's read of it) must reject a `risk_premium_rate` older than `maxAge` and fall back to a **conservative default** — ideally `cap_spot(T) = w(T)·(C−1)·apyAtTarget`, which the wrapper can compute on-chain from `MorphoBaseRateV1`'s `apyAtTarget` *without* the Lambda. Fail safe (over-charge), not fail cheap. This mirrors the `maxLiveGapSec` freshness pattern already in the oracle stack.
- **Asymmetric update policy.** Ratchet **up eagerly** (write immediately when the gap rises) and **decay down lazily** (only after the gap clears plus the 24h hold of §9.3). Being late to *raise* is exploitable; being late to *lower* merely overcharges briefly — so the two directions get different urgency.
- **Lambda-independent backstops.** The `MorphoBaseRateV1` clamp and LP-side pool-sizing (§8 item 5) hold even if the premium is wrong or stale — neither depends on the Lambda.

**External-data dependency.** The spot component (§9.1–9.3) is memoryless — a pure function of the current on-chain `spotIdx` and `apyAtTarget`. The long component (§9.4) needs the **external reference `R_ref`** — the prevailing USDC rate across other venues — which the Lambda must fetch (and ideally smooth). This is a natural fit for an off-chain process, but it adds an external-data dependency that must itself fail safe: a missing or stale `R_ref` should fall back to a conservative *low* value so the long premium over-charges rather than under-charges. (A simpler `rateAtTarget` trailing average is an in-DB fallback, but it only catches drift faster than its lookback — see §9.4.)

### 9.7 Market-size invariance

The ratchet keys **only on rate quantities** — `(spotIdx − apyAtTarget)`, utilization band, duration, `rateAtTarget` drift — all dimensionless and independent of the backing Morpho market's free liquidity `L`. So the same rate-state yields the same premium whether the market is $1M or $1B. **This is correct, not an omission:** the quantity the premium cancels — the per-notional edge `Δ baseRate` — is *itself* L-invariant (§6 observation 2; the `spotIdx` shift depends only on how far the rate was pushed, not on `L`). An L-aware premium would be pricing the wrong variable.

The attack's L-dependence — cost, capital, and profitability (the §7.7 liquidity threshold, `min Kairos pool collateral = manip-cost ∝ L`) — is carried by the **companion defense, pool-sizing**, which *does* scale with `L` (§8 item 5 / §7.7 corollary: keep `pool collateral` below `manip-cost(L)`). The two defenses are deliberately orthogonal:

| Defense | Keys on | Scales with `L`? | Job |
|---|---|---|---|
| **Risk-premium ratchet (§9)** | rate state (spotIdx gap, `apyAtTarget − R_ref`) | **No** | cancel the per-notional rate edge |
| **Pool-sizing (§8 item 5)** | pool collateral vs `manip-cost(L)` | **Yes** | keep the pool below the depth where the edge pays out |

The ratchet asks *"how inflated is the rate right now?"*; pool-sizing asks *"is this market deep enough for a manipulated edge to pay out at all?"* (the §7.8 thresholds). Both are required; **do not bolt market-size logic onto the ratchet** — it belongs in the pool-sizing lever.

One L-dependent side effect is real but benign: small Morpho markets have lumpier utilization, so a single organic borrower can pin utilization high and trip the ratchet more often than in a deep market. Because the premium is **intent-agnostic** (§9.1), this is not a manipulation gap — a genuinely elevated `spotIdx` means a BUY_FLOATING really is locking an inflated fixed rate, so the charge is fair either way. The only cost is more frequent premium activation on small/volatile markets (a UX/competitiveness consideration). Softening the trigger for small markets is *not* advised: it reintroduces L-dependence into the wrong defense and would under-charge exactly the cheapest markets to attack.
