# Aave USDC Launch Markets — Parameter Proposal

> This document proposes the full `createMarket` parameter set for KairosSwap's initial Aave V3 USDC borrow-rate markets — three paired markets (30d / 60d / 90d) with USDC as the swap token — and provides the supporting analysis behind each risk-bearing parameter. Values are summarized in §3; rationale, formulas, empirical calibration, and trade-off framing for each parameter live in §4.
>
> **Revision note (Aug 2026).** Rewritten against the reworked bucket system: sub-buckets are now (entry-window × rate-band) cohorts with exact netting, `bucketInterval` is **floored** (not capped) by E729 at `swapTerm / 6`, and the LP-facing cost model is the measured mint/burn spread rather than aggregation bias. Leverage re-based on the live Victory-model premiums (asymmetric, near-flat across tenors — see §4.1): ladder is 2x / 2x / 1.75x, replacing the placeholder-derived 3x-class ladders of earlier drafts. The prior 12h/24h × 61–121-bucket schemes fail `createMarket` validation under current code. **The §4.1 liquidation-threshold formulas are also corrected** — earlier drafts subtracted the risk premium on the BUY_FIXED side (`swapRate_X = base − rp`), contradicting the contracts; with the code-true signs the binding leverage constraint moves from the pool side to the buyer side.

## 1. Scope

| | |
|---|---|
| **Reference rate** | Aave V3 USDC variable-borrow cumulative index (Ethereum mainnet) |
| **Swap token** | USDC (Ethereum mainnet) |
| **Markets** | 3 pairs (BUY_FIXED + BUY_FLOATING) at 30d / 60d / 90d → 6 sub-markets total |
| **Network** | Ethereum mainnet |

## 2. Oracle Topology

| Slot | Contract | Notes |
|---|---|---|
| `referenceRateOracle` | `CumulativeIndexBorrowAave` (existing, shared across all 3 pairs) | Direct, never wrapper-fronted (policy). RAY-scaled. `rateConvention = Cumulative (0)`. |
| `baseSwapRateOracle` (BUY_FIXED) | `UpgradableTenorRateOracle` (per-tenor UOW) → [`IndexBaseRateV1`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/IndexBaseRateV1.sol) | Compounded (bumped) per-tenor quote — pool-safe upper bound on the leg the buyer pays. One UOW per tenor so the downstream model can be hot-swapped per market. |
| `floatingBaseSwapRateOracle` (BUY_FLOATING) | `UpgradableTenorRateOracle` → `RawIndexBaseRateV1` (same file, same observation ring) | Raw (un-bumped) quote: the BUY_FLOATING buyer receives the fixed leg, so quoting the lower bound keeps the pool from paying a rate the borrow index can't realize. |
| `riskPremiumOracle` (BUY_FIXED) | `UpgradableSidedPremiumOracle(isUpperSide=true)` → `RiskRateOracle` ← **Victory Lambda** | Reads `getUpRateByTenor`. |
| `riskPremiumOracle` (BUY_FLOATING) | `UpgradableSidedPremiumOracle(isUpperSide=false)` → `RiskRateOracle` ← **Victory Lambda** | Reads `getLoRateByTenor`. |

### Victory premium pipeline

The "Victory risk premium oracle" is a producer/consumer pair, not a single contract:

1. **Producer (off-chain)** — [`pricing_oracle_victory` Lambda](../packages/lambdas/pricing_oracle_victory/) reads live Aave IRM params + 12h-averaged utilization on Ethereum mainnet, computes per-tenor up/lo premiums (APY, WAD), and posts them to `RiskRateOracle` on Ethereum mainnet every 12h.
2. **On-chain destination** — [`RiskRateOracle`](../packages/hardhat/contracts/oracles/RiskRateOracle.sol) implements `IDualSidedPremiumOracle` with timelocked posting; stores premiums per-tenor with up/lo separation.
3. **Per-side wrappers** — One [`UpgradableSidedPremiumOracle`](../packages/hardhat/contracts/oracles/wrappers/UpgradableSidedPremiumOracle.sol) per (tenor × side), pinned to `defaultTenorSeconds` matching the market term and routing to `getUpRateByTenor` (BUY_FIXED) or `getLoRateByTenor` (BUY_FLOATING) on `RiskRateOracle`. Exposes `IRateOracle.getRate()` to SwapCore.

> Note: the on-chain `FixedRatePricingOracleVictory.sol` is the *base rate* model (different role); it goes in the `baseSwapRateOracle` slot in alternative deploy variants, not the risk premium slot. Script 24 uses the `IndexBaseRateV1` / `RawIndexBaseRateV1` pair for base rate, which we keep here.

## 3. Per-Market Parameters

| | 30d | 60d | 90d |
|---|---|---|---|
| `swapTerm` (sec) | 2,592,000 | 5,184,000 | 7,776,000 |
| `numBuckets` | 8 | 8 | 8 |
| `bucketInterval` (sec) | 432,000 (5d) | 864,000 (10d) | 1,296,000 (15d) |
| `leverageMultiplier` | `2e18` (2x) | `2e18` (2x) | `1.75e18` (1.75x) |
| `utilFeeSlopeWad` | `0.01e18` (1%) | `0.01e18` (1%) | `0.01e18` (1%) |
| `kinkUtilization` | `0.85e18` (85%) | `0.85e18` (85%) | `0.85e18` (85%) |
| `maxKinkFeeWad` | `0.20e18` (20%) | `0.20e18` (20%) | `0.20e18` (20%) |
| `earlyExitAllowed` | `true` | `true` | `true` |
| `earlyExitFee` | `2.5e17` (25%) | `2.5e17` (25%) | `2.5e17` (25%) |
| `liquidationIncentive` | `2e16` (2%) | `2e16` (2%) | `2e16` (2%) |
| `lpWhitelistEnabled` | `false` | `false` | `false` |
| `minCollateral` (USDC atoms) | `5e6` (5 USDC) | `5e6` (5 USDC) | `5e6` (5 USDC) |
| `rateConvention` | `Cumulative (0)` | `Cumulative (0)` | `Cumulative (0)` |

## 4. Risk-Parameter Rationale

Each subsection states the proposed value, the protocol bound, and the analysis that supports it.

### 4.1 `leverageMultiplier`

The goal is to maximize leverage while keeping liquidation risk low.

- **Proposed values: 30d = 2x (`2e18`), 60d = 2x (`2e18`), 90d = 1.75x (`1.75e18`).**
- **Protocol max**: 12x (`Utils.MAX_LEVERAGE = 12e18`, [E713](../packages/hardhat/contracts/lib/Errors.sol))

**Why we minimize liquidation risk.** Two different events share the word "liquidation" and carry different stakes:

- **Pool-side liquidation** (the pool's backing for a swap is exhausted): LPs realize a full loss of that swap's allocated backing. This is the protocol-risk event — the design goal is to make it *unreachable* under any historically observed rate path.
- **Buyer-side liquidation** (the buyer's collateral is exhausted): the buyer loses their position and remaining collateral; the pool is made whole and keeps the buyer's collateral, so LPs are not harmed. This is a hedger-UX/product-trust event — the design goal is to keep it a tail event, outside the back-tested 90% CI of realized rates.

**Mechanism — where fees sit.** Fees always ride the leg the buyer *pays* ([Utils.sol](../packages/hardhat/contracts/lib/Utils.sol) — fees ride the fixed leg for BUY_FIXED, the floating leg for BUY_FLOATING; always buyer-adverse):

- **BUY_FIXED**: buyer pays fixed `baseRate + utilFee + riskPremium`, receives realized floating.
- **BUY_FLOATING**: buyer receives fixed `baseRate`, pays realized floating `+ utilFee + riskPremium`.
- Buyer collateral covers `(baseRate + utilFee + riskPremium) × T / M`; LP backing covers `baseRate × T / M` ([SwapFormulas.calculateBuyerCollateral](../packages/hardhat/contracts/lib/SwapFormulas.sol#L142) / [calculateLPCollateral](../packages/hardhat/contracts/lib/SwapFormulas.sol#L172)).

Because `utilFee + riskPremium` is the pool's edge, it *widens* the pool-side liquidation cushions and *narrows* the buyer-side ones. A side is liquidated when the realized TWAR (`r̄`, averaged over the swap's term from entry) consumes its collateral:

| Corner | Triggered when… | Threshold on term-TWAR `r̄` |
|---|---|---|
| BUY_FIXED **pool** | rates rise | `r̄ > base + fee + rp + base/M` |
| BUY_FLOATING **pool** | rates fall | `r̄ < base×(1 − 1/M) − fee − rp` |
| BUY_FLOATING **buyer** | rates rise | `r̄ > base − fee − rp + (base + fee + rp)/M` |
| BUY_FIXED **buyer** | rates fall | `r̄ < (base + fee + rp)×(1 − 1/M)` |

> **Correction vs. earlier drafts:** previous versions of this table used `swapRate_X = baseRate − riskPremium` (premium subtracted on the BUY_FIXED side), which does not match the contracts — the premium is always charged *against* the buyer. That error understated the pool-side cushions by ~`2·rp + fee` and overstated the buyer-side ones by the same amount.

**Per-tenor calibration — live Victory-model premiums.** Quoted at the Aug 2026 live state: `baseRate ≈ 4.0%`, `utilFee ≈ 0.20%`, utilization at the IRM kink (the normal, high-premium operating state for Aave USDC — the right state to size against, since collateral and forward risk are both set at entry). Premiums are the production model's per-side quotes (μ-table calibrated on Jan 2023 – Jun 2026 hourly data, 34 IRM regimes; episode-weighted p05/p95 quantiles scaled by the live IRM slopes, plus an IRM-governance regime charge):

| Tenor | M | rp up / lo (pp) | Pool-liq ↑ (BUY_FIXED) | Pool-liq ↓ (BUY_FLOATING) | Buyer-liq ↑ (BUY_FLOATING) | Buyer-liq ↓ (BUY_FIXED) |
|---|---|---|---|---|---|---|
| 30d | **2x** | 1.26 / 0.53 | 7.46% | 1.27% | 5.64% | 2.73% |
| 60d | **2x** | 1.16 / 0.63 | 7.36% | 1.17% | 5.59% | 2.68% |
| 90d | **1.75x** | 1.43 / 0.73 | 7.92% | 0.78% | 5.89% | 2.41% |

With asymmetric premiums the corner formulas use the side's own charged premium: the up-premium rides the BUY_FIXED fixed leg, the lo-premium rides the BUY_FLOATING floating leg.

**The premium structure is why the ladder is low and flat.** Two measured facts overturned the earlier √T-symmetric placeholder framework (and its 3x/2.5x/2.25x ladder, whose cushions go *negative* against the real model):

1. **Risk is nearly flat across tenors.** The measured 90% deviation bands of realized term-TWAR vs entry (Jan 2023 – Jun 2026): +294/+350/+405bp up and −261/−322/−413bp down at 30/60/90d — mild growth, nowhere near √T. Aave rates move in persistent episodes (utilization shifts, IRM changes), so a 30d average moves almost as much as a 90d one. This kills the "short tenor = safer = more leverage" premise; hence a near-uniform ladder.
2. **Risk is asymmetric.** Up-side premiums run ~2× lo-side near the kink — the spike direction dominates. The binding corner is therefore the BUY_FLOATING buyer (rates rise, smaller lo-side collateral).

**Pool-side is deeply safe.** Pool-liq thresholds sit `base/M + fee` beyond the band edges — **~2.2–2.5pp** at the proposed ladder, i.e. the term-TWAR must roughly double (or fall by ~70%+) from entry. See the tail note in [launch_markets_summary.md §2](launch_markets_summary.md) on the worst ~1% of 2023–24 episodes.

**Buyer-side is the binding corner.** Binding cushions (BUY_FLOATING buyer threshold vs the up-band edge, regime charge counted in the band — the conservative reading): **+37 / +42 / +46bp** at 2x / 2x / 1.75x, a uniform ~+40bp standard. Under the liberal reading (regime charge excluded from the band) the same ladder holds +53 / +75 / +103bp. Binding M* ≈ **2.4x / 2.4x / 2.1x** — the alternative ladder 2.25x/2.25x/2x is defensible only under the liberal reading (+26/+48/+67bp; +11/+16/+11bp conservative) and was passed over for it.

**Band-edge alignment bonus.** At 2x the mint/burn cap-bind threshold (§4.8) is exactly 2× the float — at a 4.0% float that is 8.0%, precisely the band-4/band-5 boundary, so the entire band holding likely entries nets exactly. 1.75x pushes it to 2.33× float.

**What a band-bounded rate regime means concretely.** If the floating rate stays within, say, 3–5%: pool-side liquidation is unreachable (worst-placed thresholds ≥7.4% and ≤1.3%), while buyer-side liquidation *is* reachable for buyers who enter near one edge and see a sustained ~1.6pp adverse TWAR move (e.g. a BUY_FLOATING buyer entering at 4% base is liquidated if term-TWAR sustains ≈5.6–5.9%). That asymmetry is by construction: the buyer's fees fund the pool's extra cushion.

**Stress profile.** Per-swap LP-side liquidation only burns that swap's allocated backing, not the whole pool. The diversification across (a) the 30/60/90d ladder, (b) BUY_FIXED + BUY_FLOATING per tenor, and (c) directional offset between sides should keep aggregate pool drawdowns well below per-swap losses, even in regimes that breach individual thresholds.

**Why this M choice is load-bearing for the rest of the parameter set.** The leverage choice doesn't just affect LP yield; it also determines liquidation frequency (input to §4.3 `liquidationIncentive` and §4.6 `minCollateral`), the mint/burn-tax band thresholds (§4.8), and the implied min notionals. Those parameters were sized with retail-priority UX in mind, accepting that floor-sized swap liquidations land below permissionless-breakeven and require a protocol-funded keeper backstop (§6).

**Caveats — open work before locking values.**

- **Premiums are state-dependent.** The quotes above are the model's output at today's near-kink utilization and the current (post-flattening) IRM. Utilization falling below the kink shrinks premiums and widens cushions at fixed M; an IRM governance change re-prices instantly. The near-kink state is Aave USDC's structural operating point, so it is the right sizing state — but the numbers should be re-quoted at deploy time.
- **2023–24 episode replay pending.** The worst ~1% of the full-history deviation distribution (spike-crash episodes) would have tested pool-side thresholds for entries at spike peaks; replaying those entries through the live pricing model (which would have charged far wider premiums at those states) is the remaining validation of the pool-side story.
- **2.25x/2.25x/2x is the calibration-conditional upgrade** — defensible if the IRM-governance regime charge is judged to belong in pricing but not the liquidation band (the "liberal reading": +26/+48/+67bp cushions). Worth ~12–14% capital efficiency; deliberately not taken at launch.

**Sources**: [SwapFormulas.sol](../packages/hardhat/contracts/lib/SwapFormulas.sol), [lp_economics_summary.md §3, §5, §7](lp_economics_summary.md), [lp_economics_brief.md](lp_economics_brief.md).

### 4.2 Utilization fee curve (`utilFeeSlopeWad`, `kinkUtilization`, `maxKinkFeeWad`)

- **Proposed values:**

| | 30d | 60d | 90d |
|---|---|---|---|
| `kinkUtilization` | `0.85e18` (85%) | `0.85e18` (85%) | `0.85e18` (85%) |
| `utilFeeSlopeWad` | `0.01e18` (1%) | `0.01e18` (1%) | `0.01e18` (1%) |
| `maxKinkFeeWad` | `0.20e18` (20%) | `0.20e18` (20%) | `0.20e18` (20%) |

- **Protocol bounds**: `kinkUtilization < 1e18` ([E716](../packages/hardhat/contracts/lib/Errors.sol)), `utilFeeSlopeWad ≤ 10e18` ([E718](../packages/hardhat/contracts/lib/Errors.sol)), `maxKinkFeeWad ≤ 10e18` ([E719](../packages/hardhat/contracts/lib/Errors.sol)).

#### Mechanism

The fee is a path-independent integral over a kinked piecewise marginal curve `f(u)` ([SwapFormulas._feeIntegral](../packages/hardhat/contracts/lib/SwapFormulas.sol)):

| Region | Marginal `f(u)` | Antiderivative `F(u)` |
|---|---|---|
| `u ≤ kink` | `slope × u` | `slope × u² / 2` |
| `u > kink` | `slope × kink + maxKinkFee × ((u−kink)/(1−kink))²` | `F(kink) + slope×kink×(u−kink) + maxKinkFee × (u−kink)³ / (3 × (1−kink)²)` |

`f` and `F` are continuous and differentiable at the kink by construction. A buyer entering when pre-trade global utilization is `uPre` and post-trade is `uPost` pays an *average* fee rate `(F(uPost) − F(uPre)) × totalLiquidity / tradeSize` ([SwapFormulas.calculateUtilizationFee](../packages/hardhat/contracts/lib/SwapFormulas.sol)) — so splitting a trade into N sub-trades is fee-neutral. The fee is added to the buyer's swap rate APY and ultimately accrues to the LP pool ([CLAUDE.md fees table](../packages/hardhat/contracts/CLAUDE.md)).

#### Design goals

1. **Preserve LP withdrawal cushion.** Keep equilibrium utilization at or below `kink` so `(1 − kink)` of the pool stays liquid for LP withdrawals.
2. **Incentivize LP supply when nearly consumed.** Rising utilization → rising marginal fee → rising LP ROC → attracts deposits → utilization falls. The wall above kink is the dominant lever; the linear slope below it is a secondary signal.

#### Why uniform across tenors

Each market has its own LP pool — capital doesn't share across tenors, so an LP in a 90d market doesn't benefit from a 30d market's faster recycling. The kink defines a *fraction* of the pool that stays liquid (`1 − kink`), not a duration; that fraction is equally valuable regardless of `T`. And LPs self-select tenor at deposit, so they've already priced in lockup duration — varying kink by tenor would be paternalistic and would create cross-tenor buyer inequity (a 90d buyer at u=80% would face quadratic fees while a 30d buyer at the same u stays in the linear region).

Tenor *does* enter the buyer's effective deterrence — fees are quoted in APY but the dollar cost scales with `T/365`, so the same APY curve naturally hits longer-tenor swaps harder in dollar terms. That's the whole tenor adjustment we need; no need to also vary the curve shape.

#### Why slope=1% (and not lower)

Below kink, slope's contribution to LP yield is small today — at `u=80%`, average utilFee revenue per swap ≈ `slope × u² / 2 = 0.32%` APY, dwarfed by `riskPremium`-driven ROC ([§6 of lp_economics_summary.md](lp_economics_summary.md#L70)). One could argue for `slope=0.5%` on cheaper-buyer grounds.

We pick `1%` to preserve headroom against future `riskPremium` reduction. As the rate model matures and tail uncertainty shrinks, `riskPremium` should fall — at which point `utilFee` becomes a relatively bigger share of buyer fees and LP yield. Locking in 1% now avoids needing a market-param amendment later. (Cost today: ~0.16% APY of avoidable buyer fee at u=80% — small.)

#### Marginal fee `f(u)` (APY)

Identical curve across all three tenors:

| `u` | f(u) APY |
|---|---|
| 50% | 0.50% |
| 70% | 0.70% |
| 80% | 0.80% |
| 85% | **0.85% (kink)** |
| 86% | 0.94% |
| 87% | 1.21% |
| 90% | 3.07% |
| 95% | 9.74% |
| 98% | 15.87% |
| 100% | 20.85% |

The quadratic region accelerates smoothly — there's no hard wall at `kink + 1%`. Buyers are less deterred from crossing the kink itself; the wall really kicks in at `u ≥ 90%`. In equilibrium, utilization should settle near or just past kink, with the top ~10–15% of the pool effectively untapped.

#### Average fee a typical mid-size trade pays

For a buyer entering when the pool is at `uPre=70%` and pushing to `uPost=85%` (a meaningful but not extreme trade ending exactly at kink), the avg APY paid is `(F(0.85) − F(0.70)) / 0.15 = 0.78%`. Dollar cost over term:

| Tenor | Avg APY paid | Dollar cost |
|---|---|---|
| 30d | 0.78% | 0.064% |
| 60d | 0.78% | 0.128% |
| 90d | 0.78% | 0.191% |

Sub-20bp of notional even at 90d — well below `riskPremium` and `liquidationBounty`, so the curve doesn't dominate normal trading economics; it activates as a meaningful brake only when `u` is well above kink.

#### Caveats & sensitivities

- **maxKinkFee=20% is the proposed param for Aave USDC specifically.** Aave borrow utilization is sticky and slow-moving, so the >kink region is mostly latent. For a more volatile reference rate (e.g. ETH staking under stress, or chains with thinner LP supply), revisiting 30–50% would be reasonable.
- **The fee is not a major LP yield source in normal operation.** Below kink, an LP at `u=80%` collects ≈ 0.32% APY of utilFee revenue averaged over filling, dwarfed by the `riskPremium`-driven ROC in [§6 of lp_economics_summary.md](lp_economics_summary.md#L70). Its primary job is the equilibrium-signal / cushion-defense role, not yield — *today*. As `riskPremium` shrinks, this balance shifts (see slope rationale above).

### 4.3 `liquidationIncentive`

- **Proposed value: 2% (`2e16`)** — applied uniformly across 30d / 60d / 90d.
- **Protocol bound**: ≤ 5% hard cap ([E714](../packages/hardhat/contracts/lib/Errors.sol)).

**Mechanism.** Bounty prefunded by buyer at swap entry as `requiredBuyerCollateral × liquidationIncentive` ([SwapCore.sol](../packages/hardhat/contracts/SwapCore.sol)). On normal expiry, returned to buyer. On liquidation, paid to liquidator from the prefund (buyer-side liquidation) or from LP backing (pool-side liquidation, [Utils.sol](../packages/hardhat/contracts/lib/Utils.sol)).

**Liquidator economics framework.** Bounty must cover liquidator gas + margin for permissionless liquidations to be reliable:

```
minCollateral × liquidationIncentive  ≥  1.5 × liquidator_gas_cost
```

Liquidation gas cost benchmarks (pre-bucket-rework measurements; **re-measure before launch**, see §5):

- Cold liquidation gas (typical): **~134k**
- Cold liquidation gas (worst case incl. escrow path): **~200k**
- Liquidation touches only the swap's own sub-bucket — it does not scale with `numBuckets` or book occupancy.

At the 1-1.5 gwei mainnet benchmark + ~$2,280 ETH:

| Gas regime | Liquidator cost (134k) | Liquidator cost (200k) |
|---|---|---|
| 1 gwei | $0.31 | $0.46 |
| 1.5 gwei | $0.46 | $0.68 |

#### Inverse coupling with `minCollateral`

`liquidationIncentive` and `minCollateral` (§4.6) are mechanically coupled — the bounty floor on the smallest legal swap is their product:

```
bounty_floor = minCollateral × liquidationIncentive
```

So for any target bounty floor (e.g., "$1 to keep liquidator interested at 1.5 gwei worst case"), the two parameters trade off inversely. Concrete combos producing the same ~$1 bounty floor:

| Combo | minCollateral | liquidationIncentive | Implied min notional (90d, 1.75x) |
|---|---|---|---|
| A | $20 | 5% | ~$3,500 |
| B | $50 | 2% | ~$8,900 |
| C | $100 | 1% | ~$17,700 |
| D | $200 | 0.5% | ~$35,500 |

All four combos give the same liquidator economics on the floor swap. They differ in two ways:

- **Min trade size** (driven by `minCollateral`) — lower = more retail-friendly
- **Buyer prefund on typical (non-floor) swaps** (driven by `liquidationIncentive`) — for a $100k 90d swap, prefund scales linearly with incentive: 5% = $30, 2% = $12, 1% = $6, 0.5% = $3

#### Why we chose UX over self-funded liquidation

The combo we picked — **`minCollateral = 5 USDC, liquidationIncentive = 2%`** — produces a bounty floor of **$0.10**, well below the ~$0.46-0.68 liquidator cost at the 1-1.5 gwei benchmark. **Floor-sized swaps will not be permissionlessly self-funding for liquidators.**

This is a deliberate UX-first choice:

1. **Retail accessibility comes first.** The implied min notional at $5 minCollateral is ~$0.9k–$4.1k by tenor — small enough for retail hedgers to test the protocol with real positions. Pushing minCollateral up to make liquidations self-fund would gate out the entire small-loan-hedging segment.
2. **Buyer prefund stays modest at 2%.** Even on $100k swaps, the prefund (~$3-12 by tenor) is small enough not to feel like meaningful friction. Going to 5% would triple this without changing the floor outcome (still sub-breakeven).
3. **Liquidations are rare** (per §4.1 — all four corners outside the 90% CI). Subsidizing the rare floor-swap liquidation via a protocol-funded keeper is operationally cheap (<$10/month at expected launch volume) and a much better trade than gating retail entry.
4. **Permissionless liquidations still work for mid-large swaps.** At 2% incentive, swaps with collateral ≥ $34 self-fund at 1.5 gwei worst case (notional ≥ ~$6.0k on 90d, ~$10.3k on 60d, ~$20.7k on 30d at the live 4.0% base). Only the small-swap tail needs keeper backstop.

In short: **we paid for retail entry with a small protocol keeper subsidy** rather than paying for it with a higher minCollateral floor that would deter retail. The keeper also earns a second job under the new bucket system — prompt liquidation is what keeps the residual mint/burn tax near zero (§4.8) — so the backstop is now doubly justified. The keeper's role and operational cost are documented in §6.

**Why 2%.**

- **Liquidations expected to be rare.** All four corners of the §4.1 leverage proposal sit *outside* the empirical 90% CI of historical realized Aave USDC TWAR. Liquidations are tail events.
- **Buyer cost is dominantly opportunity cost.** Bounty is refunded if no liquidation (should be >99% of cases with these market params). For a $100k notional swap on 90d, the prefunded bounty at 2% is `$616 × 0.02 = $12.32`, locked for 90 days. Expected actual cost ≈ $12.32 × 0.05 APY × 90/365 ≈ **$0.15** per swap. Negligible.
- **Pool indifferent in buyer-side liquidations** (bounty came from buyer prefund). In pool-side liquidations, pool pays `poolBacking × liquidationIncentive` to liquidator instead of returning it to buyer — at 2%, that's a small slice (~$12 of $616 backing on a $100k 90d swap) of an already-lost backing.
- **2% over 1%** maintains meaningful liquidator margin on mid-large swaps without giving up much vs 5%. For example: at 2%, permissionless breakeven is ~$34 collateral at 1.5 gwei worst case (vs $76 at 1%) — covers a much wider notional range without keeper.
- **2% under 5%** keeps buyer prefund ~2.5× lower, slightly less retail friction.

**Permissionless coverage at 1.5 gwei worst case ($0.68 liquidator cost):**

```
Breakeven minCollateral × 0.02 = $0.68  →  minCollateral ≥ $34  (notional ≥ $6.0k–$20.7k by tenor)
1.5× margin                            →  minCollateral ≥ $51  (notional ≥ $9.0k–$31.0k by tenor)
```

So mid-large swaps are permissionlessly liquidatable at 2%; smaller swaps need keeper backstop (see §6).

**Sources**: [SwapFormulas.calculateBuyerCollateral](../packages/hardhat/contracts/lib/SwapFormulas.sol#L87), [Utils.liquidateSwap](../packages/hardhat/contracts/lib/Utils.sol), [test-foundry/MaxOccupancyGasBudget.t.sol](../packages/hardhat/test-foundry/MaxOccupancyGasBudget.t.sol) — current gas-budget methodology (isolated measurement).

### 4.4 `earlyExitAllowed` / `earlyExitFee`

- **Proposed values**: `earlyExitAllowed = true`, `earlyExitFee = 25% (2.5e17)` — applied uniformly across 30d / 60d / 90d.
- **Protocol bound**: fee ≤ 100% ([E717](../packages/hardhat/contracts/lib/Errors.sol)), goes to LP pool.

**Why we allow early exit.** The target user is a hedger with an underlying Aave loan, not a rate-trader committed to the full term. Real-world events (loan paid off, refinanced, collateral changes, life events) make mid-term exit a legitimate UX requirement and there is no secondary market for swap positions at this time.

**Mechanism — two layers of LP protection.**

The fee is applied on top of an already-asymmetric exit settlement rule ([Utils.calculateEarlyExitSettlement](../packages/hardhat/contracts/lib/Utils.sol)):

| Buyer's projected MtM at exit | What buyer settles | Structural effect |
|---|---|---|
| **In profit** (rates moved in their favor) | **Accrued portion only — forfeits projected future gains** | LP keeps the would-have-paid amount |
| **In loss** (rates moved against them) | **Full accrued + projected** (locked in) | LP collects projected losses now |

The fee then layers on top: `earlyExitFee = netObligation × earlyExitFee / WAD`, charged to whichever direction the swap settles.

So **early exit already structurally favors LPs before any fee is applied** — the fee is incremental adverse-selection compensation, not the primary protection.

**Why a fee is still needed — the adverse-selection problem.**

LPs do not benefit on every exit and have no say whether a buyer exercises it. Whether a specific exit helps or hurts the LP depends on what rates do *after* exit:

| Buyer at exit | Rate path after exit | LP outcome (vs. hold-to-maturity) |
|---|---|---|
| Profit | Continuation (rates keep favoring buyer) | **LP wins** — forfeit-gains captured continued movement |
| Profit | Reversal (rates revert) | **LP loses** — buyer locked in their gain before LP's natural claw-back |
| Loss | Continuation (rates keep favoring LP) | **LP loses** — collected projected, missed bigger payout at maturity |
| Loss | Reversal (rates revert) | **LP wins** — locked in payment before buyer's recovery |

Sophisticated speculators time exits opportunistically based on current `baseRate` — they exit profitable positions right before reversion (Cell 2) and hold losing positions hoping for reversion (avoid Cell 3). Their exit population is biased toward LP-loss cells. **The fee is specifically priced to compensate LPs for this adverse-selection risk.**

Under random-exit assumptions (pure hedgers, no timing skill), the wins and losses cancel and `E[LP value from exit] = E[hold-to-maturity LP value] + fee`. Under sophisticated-speculator flow, fee revenue must offset the timing-skill extraction or LPs lose in expectation.

**Why 25%.**

Net speculator capture at different fee levels (combining the forfeit-gains rule + the fee) for a mid-tenor exit:

| `earlyExitFee` | Speculator's effective fraction of theoretical max gain |
|---|---|
| 0% | ~33% (forfeit rule only) |
| **25%** | **~25%** |
| 50% | ~17% |
| 75% | ~8% |

The forfeit-projected-gains rule alone already cuts speculator capture — most of the work is structural, not fee-driven. **25% on top reduces it further to ~25% without making early exit feel hostile to legitimate hedgers.**

**Risk to revisit:** if speculator flow proves to dominate at launch (unlikely for a hedger-narrative product, but worth monitoring), the 25% fee may not fully compensate LPs for adverse selection. **`earlyExitFee` is immutable per market** — to change, we'd need to deploy new market pairs.

**Sources**: [Utils.calculateEarlyExitSettlement](../packages/hardhat/contracts/lib/Utils.sol), [SwapFormulas.calculateNetObligation](../packages/hardhat/contracts/lib/SwapFormulas.sol).

### 4.5 Bucket sizing (`numBuckets`, `bucketInterval`)

- **Proposed values:**

| Tenor | M | bucketInterval | numBuckets |
|---|---|---|---|
| 30d | 2x | 5d (432,000s) | 8 |
| 60d | 2x | 10d (864,000s) | 8 |
| 90d | 1.75x | 15d (1,296,000s) | 8 |

- **Protocol bounds:**
  - `numBuckets ∈ [1, 181]` ([E703](../packages/hardhat/contracts/lib/Errors.sol))
  - `bucketInterval ∈ [1200, swapTerm]` ([E704](../packages/hardhat/contracts/lib/Errors.sol))
  - `numBuckets × bucketInterval ≥ swapTerm + bucketInterval` ([E705](../packages/hardhat/contracts/lib/Errors.sol))
  - `bucketInterval × 6 ≥ swapTerm` ([E729](../packages/hardhat/contracts/lib/Errors.sol); `MAX_ACTIVE_WINDOWS = 6`)
- **Decision rule:** every tenor takes the **finest interval E729 allows** (`swapTerm / 6`), with `numBuckets = 8` (the E705 minimum of 7, plus one ring slot of settlement-lag slack).

> **⚠ Direction reversal vs. the earlier draft.** E729 used to *cap* the interval (forcing ≥24 buckets, "finer is safer"); it now **floors** it at `swapTerm / 6` as a DoS bound on valuation gas. The previous 12h/24h × 61–121-bucket schemes fail `createMarket` today. Coarse windows are no longer a precision sacrifice — precision now comes from rate-banding and exact netting *within* each window, described below.

#### What buckets are now

A "bucket" is an entry-time window (one `bucketInterval` wide, ring-indexed over `numBuckets` slots). Within each window, swaps are further cohorted by a 9-band geometric **rate ladder** on their entry base rate — low cap ≤1.5%, seven narrow bands over (1.5%, 28%] — (1.5, 2.28], (2.28, 3.46], (3.46, 5.26], (5.26, 8], (8, 12.15], (12.15, 18.5], (18.5, 28] — and an open cap >28% ([Utils.rateBandIndex](../packages/hardhat/contracts/lib/Utils.sol)). The unit of pool valuation is the **(window × band) sub-bucket**, with hot/cold storage split so the mark path touches only live aggregate state.

The E729 window ceiling (6 full windows, 7 active at the boundary) × 9 bands bounds any single pool valuation at **63 occupied sub-buckets** regardless of book size. That bound is what lets the valuation afford *exact* per-sub-bucket math:

- **Exact netting (the normal case).** When no member's collateral cap can bind a sub-bucket's mark — checked per mark (accrued and fair independently) by the netting gate in [SwapFormulas.priceBucketForPool](../packages/hardhat/contracts/lib/SwapFormulas.sol) — the sub-bucket's aggregate value equals the true per-member sum to within a dust-sized margin. No aggregation bias, no representative-position approximation: netting is exact for all three rate conventions.
- **Conservative bounds (the capped case).** When a cap could bind (entry rates far from the prevailing float — thresholds in §4.8), the sub-bucket is priced by conservative corner brackets instead: the pool's burn price rounds down and its mint price rounds up, so the *pool* is always protected. The cost of that conservatism is borne by the entering/exiting LP as a mint/burn spread — the "dispersion tax" quantified in §4.8.

Bucket sizing is therefore no longer a precision/gas dial. Precision is delivered by banding + netting; gas is bounded by the E729 ceiling by construction. The measured worst case — every one of the 63 sub-buckets occupied at maximum in-band dispersion — is a **16.29M-gas** single valuation (Cumulative convention, isolated measurement, [MaxOccupancyGasBudget.t.sol](../packages/hardhat/test-foundry/MaxOccupancyGasBudget.t.sol)) against the 16.777M design cap; realistic books (a handful of occupied bands) mark far below that.

#### Why `numBuckets = 8`

E705 requires 7 ring slots at the E729-floored interval (`term/interval + 1 = 7`). We take 8: one spare window of settlement lag before a new entry window would need a slot still held by an expired-but-unsettled cohort. Slots beyond the active set cost nothing on the valuation path — the mark enumerates *occupied* sub-buckets, not the ring — so the marginal slot is essentially free; 8 is slack without bloat.

#### Why the finest allowed interval

Nothing is gained by going coarser than `swapTerm / 6`: gas is already gate-bounded, and a coarser interval widens each cohort's entry-time span, which grows the accrued/fair divergence *within* a band and brings cap-bind onset marginally earlier for mixed-age cohorts. The finest legal interval minimizes within-window age spread at zero gas cost. It also keeps all three tenors at the same 6-window geometry, so the gas-gate analysis applies uniformly.

#### Caveats

- The bucket scheme is **immutable per market** — selected at `createMarket` time, not adjustable afterward. Changing requires deploying new market pairs.
- Worst-case valuation gas (16.29M) is a deliberately adversarial book (all 63 sub-buckets at max dispersion). It is CI-enforced against the 16.777M cap; if a future protocol change re-tunes `MAX_ACTIVE_WINDOWS` or the band ladder, the occupancy-budget suites re-pin the bound.

### 4.6 `minCollateral`

- **Proposed value: 5 USDC (`5e6` atoms)** — applied uniformly across 30d / 60d / 90d.
- **Protocol bound**: must be > 0 ([E721](../packages/hardhat/contracts/lib/Errors.sol)); applies to both buyer and LP per swap.
- **Inversely coupled with `liquidationIncentive`** ([§4.3 "Inverse coupling"](#inverse-coupling-with-mincollateral)) — the two parameters together set the bounty floor on the smallest legal swap. We deliberately chose a low `minCollateral` (UX-friendly) paired with a moderate 2% incentive, accepting that floor-sized swaps need keeper backstop.

**Function.** Floor on per-swap LP backing. Implies a minimum notional via `notional ≥ minCollateral × M / (baseRate × T/365)`. Acts as a **dust-spam deterrent** — small enough swaps become uneconomical for legitimate users (gas costs eat the value) and unprofitable for attackers.

**Why $5 is the right floor.**

1. **Spam economics.** At 1.5 gwei + ~$2,280 ETH, opening a swap costs ~$0.85 (250k cold gas), and settling another ~$0.34-0.51 (100-150k cold) — a round trip of ~$1.20-1.35. On a $5-collateral swap, that's **~25% of position value in protocol gas alone** (excluding RPC, monitoring, etc.). Spamming dust positions is structurally uneconomical. State-pollution attacks would need to sink $5 collateral *and* ~$1.20+ in gas per slot, with zero payoff. Adequate deterrence without protocol-level rate limiting. (The banded sub-bucket system also makes dust-spam gas-griefing structurally bounded: the valuation ceiling is 63 sub-buckets no matter how many dust swaps an attacker opens.)
2. **Settlement gas justification.** Single-swap cold `makePayment` is ~100-150k gas = **~$0.34-0.51 at 1.5 gwei**. On $5 collateral that's ~7-10% — acceptable. Going materially below $5 (e.g., $1) would push settlement gas to 30%+ of position value, and below $0.50 settlement becomes unrational regardless of who calls it.
3. **Implied min trade sizes are retail-friendly** (at the live `baseRate ≈ 4.0%`). Same minCollateral gives different min notionals per tenor due to leverage/tenor scaling — and those land in good places:

   | Tenor | M | Min notional at $5 | Implied LP backing |
   |---|---|---|---|
   | 30d | 2x | ~$3,042 | $5.00 |
   | 60d | 2x | ~$1,521 | $5.00 |
   | 90d | 1.75x | ~$887 | $5.00 |

4. **No tenor-scaling needed.** The natural mechanical relationship gives 90d the smallest minimum notional (most retail-friendly) at the same minCollateral. Scaling the floor up for longer tenors would erase that retail friendliness without protocol-level justification.

**Liquidation economics implication.** At $5 + 2%, bounty floor = $0.10 — below permissionless-breakeven at the 1-1.5 gwei benchmark. Floor-sized liquidations require **protocol-funded keeper backstop**:

- Permissionless breakeven at 1.5 gwei worst case: $34 minCollateral
- → swaps with collateral $5-34 require keeper
- Notional zone: 30d ($3.0k–$20.7k), 60d ($1.5k–$10.3k), 90d ($0.9k–$6.0k)

Expected operational cost is small (see §6) given liquidations are tail events.

**Buyer experience on a min-size swap (live `baseRate ≈ 4.0%`, `utilFee ≈ 0.2%` + per-tenor up-premium):**

| Tenor | Min notional | Buyer collateral | Bounty prefund @ 2% | Total upfront |
|---|---|---|---|---|
| 30d | $3,042 | $6.83 | $0.14 | ~$6.97 |
| 60d | $1,521 | $6.70 | $0.13 | ~$6.83 |
| 90d | $887 | $7.04 | $0.14 | ~$7.18 |

So a sub-$1k loan can be hedged on 90d for ~$7 of locked capital over 90 days — meaningfully retail-accessible. (Buyer collateral uses each tenor's live up-premium in the fee stack.)

### 4.7 `lpWhitelistEnabled`

- **Proposed value: `false`** — applied uniformly across 30d / 60d / 90d.
- **Immutable after creation** — cannot be changed without redeploying the market pair. Off allows permissionless LP supply; on would require `marketOwner` to add each LP to `marketLpWhitelist`.
- **Rationale**: launching permissionless. No KYC / compliance gating planned at protocol level; access controls live one layer up (frontend / wallet-screen) where they can be iterated without market redeploys.

### 4.8 LP mint/burn pricing and the dispersion tax

Not a `createMarket` parameter, but a market property the parameter choices (leverage, banding via bucket system) directly shape — and the newest part of the LP economics story. Summarized here so the launch decision is made with eyes open.

#### The three prices

The pool quotes three share prices, all queryable on-chain:

| Price | Getter | Role |
|---|---|---|
| **mint** | [`getPoolMintAndBurnPrice`](../packages/hardhat/contracts/SwapCore.sol) (first return) | What `supplyCollateral` charges — accrued-only conservative **upper** bound |
| **fair** | `getPoolSharePrice` | Netted mid-mark including the projected remaining leg — informational |
| **burn** | `getPoolBurnPrice` / `getPoolMintAndBurnPrice` (second return) | What `withdrawCollateral` pays — conservative **lower** bound |

Mint ≥ burn always; the gap is the LP's round-trip cost ("mint/burn spread"). Both sit below fair by the deferred-profit basis (unaccrued projected gains are drip-vested, not credited up front) — that basis is symmetric and cancels over a round trip, so **the spread, not the distance to fair, is the LP-facing cost**.

#### Measured behavior (honest-LP harness, steady-state turnover books)

From [DbgHonestLpRoundTrip.t.sol](../packages/hardhat/test-foundry/DbgHonestLpRoundTrip.t.sol) (90d-term harness, 5% float, CI-pinned ceilings in [LpRoundTripTaxCeiling.t.sol](../packages/hardhat/test-foundry/LpRoundTripTaxCeiling.t.sol); full findings in [lp-withdraw-tax-findings.md](../packages/hardhat/docs/lp-withdraw-tax-findings.md)):

| Book | 1.5x | 2x | 3x |
|---|---|---|---|
| Realistic: entries clustered in the bands around the float | **0 bps** | **0 bps** | **0 bps** |
| Adversarial: all 6 interior bands occupied with in-band dispersion, no keeper | 46–125 bps | 118–230 bps | 277–438 bps |
| Calm control (same books, degenerate rates) | 5–10 bps | 11–12 bps | 13–16 bps |

The headline: **a market whose base rate is generally stable pays ~zero mint/burn tax.** When entries cluster in the band holding the float and its neighbors, every sub-bucket nets exactly and the spread vanishes — measured identically at 1.5x, 2x, and 3x.

#### When tax appears, and how much

A sub-bucket only pays the conservative bracket when a member's cap could bind its **fair** mark — which happens when the entry rate is far from the prevailing float:

```
buyer-side cap-bound:  entryRate > float × M/(M−1)
pool-side cap-bound:   entryRate < float × M/(M+1)
```

At the proposed ladder (4.0% float):

| Tenor | M | Buyer-side threshold | Pool-side threshold |
|---|---|---|---|
| 30d | 2x | 8.00% (exactly the band-4 edge — all of band 4 nets) | 2.67% |
| 60d | 2x | 8.00% | 2.67% |
| 90d | 1.75x | 9.33% | 2.55% |

Properties that keep the tax small in practice:

- **NAV-proportional.** A cap-bound cohort's contribution to the spread is linear in its share of pool NAV. A short-lived rate spike that books a few swaps in a far band moves the spread by a few bps, not hundreds.
- **Self-expiring.** Cap-bound cohorts age out within one term, and drop out sooner if the float moves toward them.
- **Keeper-reclaimable.** Cap-bound and liquidatable populations are nearly the same set: with a daily liquidation sweep the buyer-side residual measures **0 bps** and the pool-side residual ≤48 bps even on adversarial books (vs. 110–230 bps unswept). The §6 keeper is therefore also the tax-hygiene mechanism.
- **CI-enforced ceiling.** [LpRoundTripTaxCeiling.t.sol](../packages/hardhat/test-foundry/LpRoundTripTaxCeiling.t.sol) fails CI if the adversarial-book spread regresses past 300 bps (dispersed) / 25 bps (calm) — the pre-fix ~400 bps class is pinned out.

**Frontend note.** `getPoolMintAndBurnPrice(marketId)` returns both transactable prices in one call — display them (or the spread) on the LP supply/withdraw flow so depositors see the live entry/exit basis.

## 5. Pre-Launch Checklist

- [ ] **Re-measure liquidation and settlement gas** on current contracts (the §4.3 134k/200k figures predate the bucket rework) and re-derive the permissionless-breakeven collateral.
- [ ] **Empirical riskPremium per tenor** from the Victory pipeline replaces the √T-scaled placeholders in §4.1; re-check M* ceilings and the 60d=3x upgrade condition.
- [ ] **Back-test augmentation for rising-rate regimes** — the declining-rate-dominated sample is the weakest link under the BUY_FLOATING buyer corner (the binding one for the M choice).
- [ ] **Validate all six parameter sets against [`Utils.validateMarketParams`](../packages/hardhat/contracts/lib/Utils.sol)** on a fork (E703/E704/E705/E729 all pass for the §3 schemes by construction, but verify end-to-end).
- [ ] **Oracle bootstrap order on a fork**: TWAR oracles `poke()`d and premium oracles posted (`isValid=true`) before `createMarket`.
- [ ] **Keeper deployed and scheduled** (§6) before first LP deposits.

## 6. Protocol Keeper Backstop

A protocol-operated bot calling `liquidateSwap` on any liquidatable swap at least **daily**, regardless of bounty profitability. It carries two jobs:

1. **Liquidation backstop for sub-breakeven swaps** (collateral $5–34; §4.3/§4.6). Liquidations are tail events at the §4.1 leverage ladder, so expected volume is near zero and operational cost is <$10/month at launch volume even pricing every liquidation at the ~$0.68 worst case.
2. **Mint/burn tax hygiene** (§4.8). Cap-bound sub-buckets are (almost exactly) the liquidatable population; sweeping them daily is what keeps the measured buyer-side dispersion tax at 0 bps and bounds the pool-side residual. This job runs even when no bounty-profitable liquidations exist, and is the reason the keeper cadence should be daily rather than opportunistic.

The keeper needs no special privileges — `liquidateSwap` is permissionless — so the backstop is trust-minimized: anyone can run a redundant copy.

## 7. References

- [SwapCore.createMarket](../packages/hardhat/contracts/SwapCore.sol) — entry point
- [SwapCore.getPoolMintAndBurnPrice](../packages/hardhat/contracts/SwapCore.sol) — transactable mint/burn prices (frontend display + §4.8)
- [Utils.validateMarketParams](../packages/hardhat/contracts/lib/Utils.sol) — all bounds checks (incl. the E729 interval floor)
- [Utils.rateBandIndex](../packages/hardhat/contracts/lib/Utils.sol) — the 9-band geometric rate ladder
- [Types.CreateMarketParams](../packages/hardhat/contracts/interfaces/Types.sol) — full param struct
- [24_deploy_aave_uow_markets.ts](../packages/hardhat/deploy/dev/24_deploy_aave_uow_markets.ts) — current oracle topology (uses static 1% premium)
- [RiskRateOracle.sol](../packages/hardhat/contracts/oracles/RiskRateOracle.sol) — on-chain destination for Victory Lambda premium posts
- [UpgradableSidedPremiumOracle.sol](../packages/hardhat/contracts/oracles/wrappers/UpgradableSidedPremiumOracle.sol) — per-side wrapper exposing `IRateOracle.getRate()` to SwapCore
- [pricing_oracle_victory/](../packages/lambdas/pricing_oracle_victory/) — Victory premium-producing Lambda
- [MaxOccupancyGasBudget.t.sol](../packages/hardhat/test-foundry/MaxOccupancyGasBudget.t.sol) / [SpotOccupancyGasBudget.t.sol](../packages/hardhat/test-foundry/SpotOccupancyGasBudget.t.sol) — worst-case valuation gas vs. the E729 design cap
- [DbgHonestLpRoundTrip.t.sol](../packages/hardhat/test-foundry/DbgHonestLpRoundTrip.t.sol) / [LpRoundTripTaxCeiling.t.sol](../packages/hardhat/test-foundry/LpRoundTripTaxCeiling.t.sol) — mint/burn tax measurement + CI ceiling
- [lp-withdraw-tax-findings.md](../packages/hardhat/docs/lp-withdraw-tax-findings.md) — full dispersion-tax investigation
- [lp_economics_summary.md](lp_economics_summary.md) — single-market LP economics
- [lp_capital_multimarket.md](lp_capital_multimarket.md) — multi-market LP capital projections
