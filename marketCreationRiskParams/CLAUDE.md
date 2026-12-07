# Market Parameter Selection — Methodology

> Reference for future Claude sessions tasked with proposing or reviewing `createMarket` parameters for a new rate market on KairosSwap. Generalizes the work captured in [aave_launch_markets.md](aave_launch_markets.md) so the framework applies to any underlying rate (Aave/Morpho/Compound borrow rates, staking yields, etc.).
>
> **Goal**: produce a defended set of `CreateMarketParams` values for a tenor ladder, with explicit risk rationale per parameter. Output should mirror the structure of `aave_launch_markets.md`.

## 1. Read First

Before proposing values, load:

| Doc | What it gives you |
|---|---|
| [aave_launch_markets.md](aave_launch_markets.md) | Worked example for the Aave V3 USDC borrow market (3 tenors). Use as template for the new market's doc. |
| [lp_economics_summary.md](lp_economics_summary.md) / [lp_economics_brief.md](lp_economics_brief.md) | LP economics framework: bias-corrected baseRate, riskPremium calibration, liquidation thresholds, ROC formulas. |
| [lp_capital_multimarket.md](lp_capital_multimarket.md) | Multi-market LP capital projections — useful for sanity-checking total capital requirements. |
| [packages/hardhat/contracts/CLAUDE.md](../packages/hardhat/contracts/CLAUDE.md) | SwapCore architecture, lifecycle, and storage layout. |
| [packages/hardhat/contracts/interfaces/Types.sol](../packages/hardhat/contracts/interfaces/Types.sol) | The authoritative `CreateMarketParams` struct. |
| [packages/hardhat/contracts/lib/Utils.sol::validateMarketParams](../packages/hardhat/contracts/lib/Utils.sol) | All hard protocol bounds — every parameter has a check there. |
| [packages/hardhat/contracts/lib/SwapFormulas.sol](../packages/hardhat/contracts/lib/SwapFormulas.sol) | Authoritative formulas for buyer/LP collateral, payments, util fee. **Use these to derive thresholds — don't rely on rule-of-thumb.** |

## 2. Inputs Required Before Drafting Params

| Input | Why it matters |
|---|---|
| Reference rate model + empirical CI distribution | Drives `leverageMultiplier`, `riskPremium`, and bucket sizing |
| Tenor ladder (e.g., 30d / 60d / 90d) | Each tenor gets its own M and bucket scheme |
| Swap token (decimals, fee-on-transfer status, blacklist behavior) | Sanity-check that `swapToken` is standard ERC20; protocol assumes no fee-on-transfer or rebasing |
| Oracle topology decision | Reference / base / risk-premium oracles for each tenor; whether wrappers (UOWs, sided-premium) are used |
| Network + gas regime | Affects whether to optimize for gas (e.g., L2 = freer hand on bucket count) |
| Stakeholder goals from PM | Target ROC, LP UX, whether early exit is enabled, whitelist posture |

If any of these aren't provided, **ask**. Don't guess.

## 3. Parameter-by-Parameter Framework

The 18 args of `createMarket` cluster into ~8 decision groups. Order to address them:

### 3.1 Oracles (`referenceRateOracle`, `baseSwapRateOracle`, `riskPremiumOracle` × 2)

- Confirm interfaces match SwapCore's expectations (`IRateOracle.getRate()`, `ITenorRateOracle.getRateByTenor()`, `IDualSidedPremiumOracle.getUp/LoRateByTenor()`).
- Confirm `rateConvention` matches what the reference oracle actually returns (Cumulative / SpotRate / SpotCompoundRate). **It's set per-oracle and immutable thereafter** ([E607](../packages/hardhat/contracts/lib/Errors.sol)).
- For premium: if a Victory-style off-chain producer feeds an on-chain destination, the wiring is **producer Lambda → `RiskRateOracle` → `UpgradableSidedPremiumOracle` (per side, per tenor) → SwapCore**. Don't conflate the on-chain base-rate model contract with the premium-oracle pipeline — they're separate roles.
- Bootstrap ordering matters: TWAR-based oracles need `poke()` before market creation; premium oracles need an initial post.

### 3.2 `leverageMultiplier` (M)

This is the binding parameter — drives LP yield, LP-side liquidation thresholds, AND the precision required from bucket sizing.

**Framework — pick M to keep LP-side liquidation thresholds outside the empirical 90% CI of realized TWAR at that tenor.**

Derivation (see `aave_launch_markets.md §4.1` for full table):

| Side | Liquidation threshold |
|---|---|
| BUY_FLOATING **buyer** (rates rise) | `swapRate_F + (baseRate + riskPremium)/M` |
| BUY_FLOATING **LP** (rates fall) | `swapRate_F − baseRate/M` |
| BUY_FIXED **LP** (rates rise) | `swapRate_X + baseRate/M` |
| BUY_FIXED **buyer** (rates fall) | `swapRate_X − (baseRate + riskPremium)/M` |

Where `swapRate_F = baseRate + riskPremium`, `swapRate_X = baseRate − riskPremium`.

**Do not use the "× (1 + 1/M)" shortcut for all four corners.** That algebraic identity only holds for the BUY_FLOATING buyer side. The other three need explicit derivation from [`calculateBuyerCollateral`](../packages/hardhat/contracts/lib/SwapFormulas.sol#L87) and [`calculateLPCollateral`](../packages/hardhat/contracts/lib/SwapFormulas.sol#L110).

**Natural M ceiling**: M* = `baseRate / (2 × riskPremium)` is the leverage at which LP-side thresholds sit exactly on the CI90 edge. Pick M comfortably below M* per tenor.

**Per-tenor M is usually right.** Forecast error grows with tenor (riskPremium widens), so M* shrinks with tenor. Uniform M either over-leverages the longest tenor or under-leverages the shortest. Worked example: 30d=3.5x / 60d=2.5x / 90d=2x for Aave V3 USDC.

**Buyer-side coverage** typically remains comfortable across the tested range — the BUY_FIXED LP corner is usually the binding constraint for borrow-rate markets (Aave USDC range overlaps that threshold).

**Frame the trade-off honestly**: "we accept LP losses only in tail events that historically haven't occurred" rather than "no liquidations." Cushion against legitimate stress comes from M, not bucket choice.

### 3.3 `numBuckets` + `bucketInterval` (bucket scheme)

**Decision rule (default)**: two-tier by leverage — **12h bucketInterval for higher-leverage tenors (M ≥ 2.5x), 24h for the lowest-leverage tenor (M ≤ 2x).** Scale `numBuckets = swapTerm / bucketInterval + 1`.

**Why M drives this**: tighter LP cushion (high M, narrow CI distance) → smaller tolerance for MtM noise → finer buckets. The lowest-leverage tenor has the widest absolute LP cushion and can absorb a coarser bucket without meaningful share-price distortion.

**Two distortion sources to evaluate** (see [Utils.calculateLpSharePrice](../packages/hardhat/contracts/lib/Utils.sol)):

1. **Within-bucket aggregation bias** — `bias ≈ N × T_bucket × Δ_intra_bucket / 2`. Stays sub-bp at any reasonable bucketInterval for typical rate moves on the underlying.
2. **Bucket-cap distortion** — bucket-level MtM is capped at `totalPoolBacking` rather than per-swap. Materializes only in narrow regimes requiring intra-bucket Δ ≈ `baseRate/M` (i.e., 150-270bp+ for typical USDC params) AND the post-spike rate sustains for the swap term. Not a typical-stress concern.

**Gas vs. precision** is empirically negligible at current Ethereum mainnet rates. From [test-foundry/GasMeasurementBuckets.t.sol](../packages/hardhat/test-foundry/GasMeasurementBuckets.t.sol):
- Marginal cost per bucket: ~**2,800 gas** (one cold SLOAD on the `lpNotional == 0` early-exit check)
- Linear fit: `cold_supply ≈ 95k + 2.8k × numBuckets` (when all buckets non-empty)
- USD impact: ~$0.01 per bucket per LP supply tx at 1.65 gwei + $2,300 ETH

So a 25-bucket vs 181-bucket choice is ~$0.50 to ~$2.30 worst-case per supply — bounded and small. **Don't over-optimize gas; pick precision to match leverage.**

**Always rerun the gas test** if proposing a bucket scheme outside the (12h, 24h) range or for tenors outside the {30d, 60d, 90d} ladder. Update the comment block at the top of `GasMeasurementBuckets.t.sol` with new measurements.

### 3.4 Utilization fee curve (`utilFeeSlopeWad`, `kinkUtilization`, `maxKinkFeeWad`)

**Mechanism.** Path-independent integral over a kinked piecewise marginal curve ([SwapFormulas._feeIntegral](../packages/hardhat/contracts/lib/SwapFormulas.sol)):

| Region | Marginal `f(u)` |
|---|---|
| `u ≤ kink` | `slope × u` |
| `u > kink` | `slope × kink + maxKinkFee × ((u−kink)/(1−kink))²` |

A buyer entering at pre-trade util `uPre` and post-trade util `uPost` pays an average fee rate `(F(uPost) − F(uPre)) × totalLiq / tradeSize` — splitting trades is fee-neutral. Fee is added to the swap rate APY and accrues to the LP pool.

**Three levers, three roles:**

| Param | Role | How to size |
|---|---|---|
| `kinkUtilization` | Soft cap on equilibrium utilization. `1 − kink` is the always-liquid fraction of the pool. | Match to PM tolerance for LP withdrawal cushion. Bound: `< 1e18` ([E716](../packages/hardhat/contracts/lib/Errors.sol)). Typical: 80–90%. |
| `maxKinkFeeWad` | Wall steepness above kink. Determines how hard buyers price out as `u → 100%`. | Higher for volatile reference rates / thin LP supply. Bound: `≤ 10e18` ([E719](../packages/hardhat/contracts/lib/Errors.sol)). Typical: 20% for sticky rates (Aave borrow), 30–50% for volatile (ETH staking under stress). |
| `utilFeeSlopeWad` | Marginal fee in linear region. Equilibrium signal *and* substitute for `riskPremium` (see below). | Bound: `≤ 10e18` ([E718](../packages/hardhat/contracts/lib/Errors.sol)). Typical: 1%. |

**Apply uniformly across tenors.** Same kink/slope/maxKink for the full ladder. Rationale:
- Each market has its own LP pool — capital doesn't share across tenors, so a 30d market's faster recycling doesn't help a 90d LP.
- Kink defines a *fraction* (`1 − kink`) that's instantly liquid; that fraction is equally valuable at any `T`.
- LPs self-select tenor at deposit and have already priced in lockup duration. Varying kink by tenor is paternalistic and creates buyer inequity (a longer-tenor buyer at the same `u` would face quadratic fees while a shorter-tenor buyer is in the linear region).
- Tenor amplification of dollar cost is automatic via `T/365` — the same APY curve hits 90d 3× harder than 30d in dollar terms. That *is* the tenor adjustment; no need to vary the curve shape on top of it.

**Slope ↔ riskPremium substitution.** Both `utilFee` and `riskPremium` are buyer fees that flow to LP yield. As the rate model matures and forecast uncertainty shrinks, `riskPremium` typically falls — at which point `utilFee` becomes a bigger share of buyer fees and LP yield. **Pick slope with this future rebalancing in mind.** Locking in 1% now (rather than 0.25–0.5%) preserves headroom without a future market-param amendment. Cost today is small (~16bp APY of avoidable buyer fee at u=80%, dwarfed by riskPremium-driven ROC).

**The fee is not a meaningful LP yield source today.** At normal utilization the utilFee revenue is dwarfed by `riskPremium`-driven ROC. Its primary role today is equilibrium signal + cushion defense; the LP-yield contribution grows as `riskPremium` shrinks.

**Defaults: `(slope=1%, kink=85%, maxKink=20%)`** — matches script 24 precedent and the Aave V3 USDC launch markets. Treat as starting point.

**When to deviate:**
- **Lower kink (70–80%)**: only if PM has a specific cushion concern not covered by tenor self-selection (e.g., very thin LP supply at launch).
- **Higher `maxKinkFee` (30–100%)**: volatile reference rate where utilization can spike hard above kink, or chains with low LP supply elasticity.
- **Lower slope (0.25–0.5%)**: only if cheaper buyer experience below kink is an explicit goal AND there's a credible path to upping `riskPremium` if utilFee economics need rebalancing later.

### 3.5 `liquidationIncentive` (coupled with §3.7 `minCollateral`)

`liquidationIncentive` and `minCollateral` are **mechanically coupled** — solve them together, never in isolation.

#### The coupling

Bounty paid to the liquidator on the smallest legal swap (the worst-case for liquidator economics) is:

```
bounty_floor = minCollateral × liquidationIncentive
```

So for any target bounty floor (e.g., "$1 to keep liquidator interested at the chain's typical gas regime"), the two parameters trade off **inversely**. Same `bounty_floor`, different combos:

| Combo (illustrative, ~$1 floor) | minCollateral | liquidationIncentive |
|---|---|---|
| A — high incentive, low floor | $20 | 5% |
| B — moderate / moderate | $50 | 2% |
| C — low incentive, high floor | $100 | 1% |
| D — minimal incentive, big floor | $200 | 0.5% |

All four produce identical liquidator economics on the floor swap. They differ on two UX axes:

1. **Min trade size** (driven by `minCollateral`) — lower = more retail-friendly, but also implies lower gas-vs-value ratio per swap.
2. **Buyer prefund on typical (non-floor) swaps** (driven by `liquidationIncentive`) — scales linearly with incentive. For a $100k 90d Aave-style swap: 5% = ~$30, 2% = ~$12, 1% = ~$6. Refunded if no liquidation.

#### The decision: self-sustaining vs. subsidized

The combination determines whether the market's liquidations **self-fund permissionlessly** at the floor:

- **Self-sustaining**: `minCollateral × liquidationIncentive ≥ liquidator_gas_cost × margin` → permissionless liquidators handle even floor-sized swaps without external subsidy.
- **Subsidized**: `bounty_floor < liquidator_gas_cost` → some swaps require a **protocol-funded keeper** (a bot run by the protocol team that triggers `liquidateSwap` regardless of bounty profitability).

Both are valid design choices, with different costs:

| Approach | Cost | When it makes sense |
|---|---|---|
| **Self-sustaining at the floor** | Higher `minCollateral` floor → gates retail entry; OR higher `liquidationIncentive` → larger buyer prefund | When liquidations may be common (high-leverage / volatile markets), or operational overhead of running a keeper is undesirable |
| **Subsidized via keeper** | Protocol bears keeper subsidy cost (~$0.50-1 per liquidation × frequency); operational overhead of running the bot | When liquidations are expected to be rare (e.g., LP cushion well outside CI90 per §3.2 framework), retail accessibility is a priority, and protocol can absorb the small subsidy |

#### Methodology

When sizing the pair, work in this order:

1. **Measure liquidator gas cost on the target chain.** Use `liquidateSwap` cold-tx benchmarks at the chain's typical gas regime. Liquidation does NOT scale with `numBuckets` (only touches the swap's own bucket), so this is a single number. See [test-foundry/GasMeasurementBuckets.t.sol](../packages/hardhat/test-foundry/GasMeasurementBuckets.t.sol) for the methodology.
2. **Estimate liquidation frequency.** Cross-reference §3.2 — if the M proposal puts all four LP/buyer thresholds outside the empirical CI90, liquidations are tail events; if it puts thresholds inside the CI band, liquidations may be common. This informs how much you can rely on the keeper backstop.
3. **Pick the design point — self-sustaining or subsidized.**
   - For **rare liquidations + retail-priority launches**: subsidized is usually right. Pick the smallest `minCollateral` that still deters dust spam (typically 1-10 USDC equivalent at current ETH gas), and the highest `liquidationIncentive` that keeps buyer prefund acceptable (typically 1-3%).
   - For **active markets + permissionless-only operation**: solve `minCollateral × liquidationIncentive ≥ 1.5 × gas_cost` and pick a combo that minimizes retail friction, accepting a higher minimum trade size.
4. **`minCollateral` floor justification (independent of liquidation):**
   - **Spam deterrence** — the swap's round-trip gas (open + settle) should be a meaningful fraction of the swap's value. ~$1 of round-trip gas at moderate ETH conditions implies $5+ minCollateral as a cleanly-deterring floor on Ethereum mainnet.
   - **Settlement economics** — single-swap `makePayment` median is ~50k gas; settlement gas as fraction of buyer collateral should stay <10% to keep the swap economically rational.
5. **Document explicitly** in the per-market doc whether the market is self-sustaining or subsidized, and why. This is a **deliberate tradeoff** the methodology should never silently default on.

#### Implications worth flagging in any per-market doc

- **Pool is mostly indifferent to `liquidationIncentive`.** Buyer-side liquidations: bounty came from buyer's prefund, pool gains the buyer's collateral on top. Pool-side liquidations: pool pays `poolBacking × incentive` from already-lost backing — small slice. So pool perspective doesn't strongly constrain incentive choice.
- **Buyer max loss in liquidation = `collateralBalance + bounty`** (buyer-side). At higher incentives the max loss is mechanically larger, but bounded by what the buyer was willing to lock in for the swap regardless. Not a strong constraint at typical incentive levels (≤ 5%).
- **Liquidator wants margin, not breakeven.** A bounty exactly equal to gas cost ("1.0× margin") doesn't motivate active monitoring — only opportunistic catches. 1.5-3× margin is needed for a real liquidator bot to bother. Account for this when sizing.

### 3.6 `earlyExitAllowed` / `earlyExitFee`

- Bool gates `exitSwapEarly`. Fee is bounded ≤ 100% (`1e18`), [E717](../packages/hardhat/contracts/lib/Errors.sol).
- **Function**: LP compensation for **adverse-selection risk** on path-dependent exits — *not* the primary defense. Goes to the LP pool.

#### Two layers of LP protection (the fee is the second layer)

[Utils.calculateEarlyExitSettlement](../packages/hardhat/contracts/lib/Utils.sol#L425) implements an asymmetric settlement rule that already favors LPs before any fee is applied:

| Buyer's projected MtM at exit | What buyer settles | Structural effect |
|---|---|---|
| **In profit** (rates moved in their favor) | **Accrued only — forfeits projected future gains** | LP keeps the would-have-paid amount |
| **In loss** (rates moved against them) | **Full accrued + projected** (locked in) | LP collects projected losses now |

The fee then layers on top: `earlyExitFee × netObligation`, charged to whichever direction the swap settles. **The forfeit-gains rule does most of the LP protection work; the fee is incremental compensation for adverse selection.**

#### Adverse selection is the real concern

LPs do *not* benefit on every individual exit. Whether a specific exit helps or hurts the LP depends on what rates do *after* exit:

| Buyer at exit | Rate continuation | Rate reversal |
|---|---|---|
| **Profit** | LP wins — forfeit captures continued movement | **LP loses** — buyer locked in gain before LP's claw-back |
| **Loss** | **LP loses** — collected projected, missed bigger payout | LP wins — locked in payment before buyer's recovery |

Sophisticated speculators exit profitable positions opportunistically based on the current `baseRate` (timing reversion). Their exit population biases toward Cell 2 (profit + reversal) — the LP-loss cell. Hedgers, by contrast, exit on underlying-position events with no rate-timing skill; their exit population is roughly random across cells.

#### Expected-value framework

```
E[LP value from exit] = E[hold-to-maturity LP value] + fee − adverse_selection_extraction
```

- **Pure hedger flow**: `adverse_selection_extraction ≈ 0` → fee is pure LP gain
- **Sophisticated speculator flow**: `adverse_selection_extraction > 0` proportional to (rate vol × speculator skill × frequency) → fee must offset it for LPs to come out neutral

#### Methodology

1. **Identify the expected user mix** for the market.
   - Hedger-dominated (e.g., loan-rate hedging products) → fee is mostly fee-revenue upside; sizing prioritizes hedger UX
   - Speculator-dominated or mixed → fee must be sized to compensate adverse-selection extraction
2. **Compute speculator-capture under candidate fee levels** (combining forfeit-gains rule + fee). For mid-tenor exits, the forfeit-gains rule alone cuts speculator capture to ~33% of theoretical max gain. Each 25pp of fee subtracts roughly 8pp more.

   | `earlyExitFee` | Speculator's effective fraction of max gain |
   |---|---|
   | 0% | ~33% |
   | 25% | ~25% |
   | 50% | ~17% |
   | 75% | ~8% |
3. **Match fee to expected adverse-selection magnitude.**
   - Hedger-priority launches with bounded speculator presence: **25% is typical** — strong structural deterrent (forfeit rule does the heavy lifting), light hedger friction.
   - Mixed flow with materially priced rate volatility: **50%** gives more cushion at cost of hedger UX.
   - Heavy speculator concern or low-rate-vol market with poorly-priced `riskPremium`: **75%+** acceptable but punishing.
4. **Document explicitly that `earlyExitFee` is immutable per market.** Wrong sizing requires deploying new market pairs to fix. The decision should include explicit launch-period monitoring criteria (early-exit frequency, profit-vs-loss exit split, clustering at rate extrema) so a follow-up market with a different fee can be staged if needed.

#### `earlyExitAllowed = false` — when to consider

Disabling early exit entirely is the strongest LP protection but rejects all legitimate hedger mid-term exits. Reasonable only if:
- The market is explicitly speculation-only (no hedger persona)
- Adverse-selection risk is materially large and `riskPremium` cannot price it
- Operational simplicity outweighs UX cost

For most markets — **default to `true` with a calibrated fee.**

### 3.7 `minCollateral` (uint88, swap-token decimals)

> **Always co-design with §3.5 `liquidationIncentive`.** The two parameters are inversely coupled (`bounty_floor = minCollateral × liquidationIncentive`) and the methodology for sizing them lives in §3.5. This section documents the standalone considerations that constrain `minCollateral` independent of the coupling.

- Must be > 0, [E721](../packages/hardhat/contracts/lib/Errors.sol). Applies to **both buyer and LP per-swap**.
- **Function**: dust-spam deterrence + settlement-economics floor.
- **Implies a minimum notional**: `notional ≥ minCollateral × M / (baseRate × T)`. Same `minCollateral` produces materially different min notionals across tenors due to leverage/tenor scaling — at the same value, **shorter/higher-leverage tenors have *larger* min notional, not smaller**. Don't reflexively scale `minCollateral` up for longer tenors; the natural mechanics already make 90d the most retail-friendly at uniform `minCollateral`.
- **Sizing floors (independent of liquidation):**
  - **Spam deterrence** — round-trip gas (open + settle) should be a meaningful fraction of swap value (e.g., ≥20% at typical chain gas). For Ethereum mainnet ~1-1.5 gwei, this lands around 5 USDC.
  - **Settlement economics** — single-swap `makePayment` median is ~50k gas (~$0.17 at 1.5 gwei). To keep settlement gas <10% of buyer collateral on the smallest swap, `minCollateral` should be ≥ ~$2.
- **Final value**: pick the larger of (spam floor, settlement floor, coupling floor from §3.5). For Ethereum mainnet retail-priority launches, this typically lands at $5-10 USDC.

### 3.8 `lpWhitelistEnabled`

- Bool, **immutable after creation**. Off allows permissionless LP supply; on requires per-market whitelist add/remove via market owner.
- **Default for permissionless launches**: false. Flip on only if there's a specific compliance / KYC reason.

## 4. Process Order

1. **Lock inputs** (oracles, tenor ladder, token, network, stakeholder goals).
2. **Map oracle topology** — which contract goes in which slot, what wrappers are needed, what bootstrap order matters.
3. **Pick `leverageMultiplier` per tenor** using the CI-cushion framework. This drives everything downstream.
4. **Pick bucket scheme** — apply the leverage-tier rule, rerun gas test if outside the standard ladder.
5. **Set fee curve** to PM goals.
6. **Set risk knobs** (`liquidationIncentive`, `earlyExitFee`, `minCollateral`) using protocol defaults unless there's a market-specific reason.
7. **Set booleans** (`earlyExitAllowed`, `lpWhitelistEnabled`).
8. **Validate against [Utils.validateMarketParams](../packages/hardhat/contracts/lib/Utils.sol::validateMarketParams)** — every value must pass each error code.
9. **Document in a new `marketCreationRiskParams/<market_name>_launch_markets.md`** mirroring the structure of [aave_launch_markets.md](aave_launch_markets.md).
10. **Update / write the deploy script** referencing the existing template at [packages/hardhat/deploy/dev/24_deploy_aave_uow_markets.ts](../packages/hardhat/deploy/dev/24_deploy_aave_uow_markets.ts).

## 5. Verification Checklist (Before Merging)

- [ ] All four liquidation thresholds derived from `SwapFormulas` for each (tenor, M) pair, not just the BUY_FLOATING buyer corner.
- [ ] LP-side cushion vs CI90 documented per tenor.
- [ ] Bucket scheme passes E703 / E704 / E705 / E729 for each tenor.
- [ ] Gas test rerun if bucket scheme is novel; comment block updated with new numbers.
- [ ] Oracle topology bootstrap order verified on a fork (or the equivalent test).
- [ ] Risk-premium oracle wired correctly (per side, per tenor) and returns `isValid=true` at intended creation time.
- [ ] Deploy script tested locally and produces all expected market IDs.
- [ ] Per-market doc (`<market>_launch_markets.md`) exists with explicit rationale for each risk-bearing parameter.
- [ ] Referenced from [marketCreationRiskParams/CLAUDE.md](CLAUDE.md) (this file) if the new market introduces a methodology refinement worth capturing.

## 6. When the Methodology Should Be Updated

This doc encodes session-built knowledge. Update it when:

- A new analysis framework is developed (e.g., better baseRate forecast model, new CI calibration approach).
- A protocol change alters parameter semantics (e.g., new bucketing or collateral mechanic). Update the references and re-run the gas test.
- A real-world stress event invalidates one of the assumptions (e.g., observed intra-day rate moves exceed the heuristic envelope used here).
- A new market type (e.g., volatility swap, principal-protected note) requires a different framework — split off a sibling CLAUDE.md rather than overloading this one.

When updating, keep the **method-first, examples-as-supporting-evidence** structure. Specific values and tables should sit in the per-market docs, not here.
