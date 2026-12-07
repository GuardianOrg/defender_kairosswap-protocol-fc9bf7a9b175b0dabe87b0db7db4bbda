# Aave Supply USDC Launch Markets — Parameter Proposal

> `createMarket` parameters for KairosSwap's Aave V3 USDC **supply-rate** markets — three paired markets (30d / 60d / 90d), USDC swap token, Ethereum mainnet. Companion to [aave_launch_markets.md](aave_launch_markets.md) (the borrow-rate proposal), which carries the full derivations; this doc states values and the *deltas* from the borrow markets. Threshold formulas follow the corrected (code-true) framework in that doc's §4.1.

## 1. Scope

| | |
|---|---|
| **Reference rate** | Aave V3 USDC supply rate — projected liquidity index (Ethereum mainnet) |
| **Swap token** | USDC |
| **Markets** | 3 pairs (BUY_FIXED + BUY_FLOATING) at 30d / 60d / 90d → 6 sub-markets |
| **Rate character** | Supply = borrow × utilization × (1 − reserveFactor): lower level (~3.3% live vs ~4.0% borrow, Aug 2026) — but measured deviation bands are nearly as wide as borrow's in absolute bp (p95 ratio ~0.85, p05 ~0.97, Jan 2023 – Jun 2026), i.e. *relatively more volatile* than borrow. This is why its ladder sits a notch below the borrow markets. |

## 2. Oracle Topology

| Slot | Contract | Notes |
|---|---|---|
| `referenceRateOracle` | [`CumulativeIndexSupplyAave`](../packages/hardhat/contracts/oracles/cumulativeIndex/CumulativeIndexSupplyAave.sol) | Aave `getReserveNormalizedIncome` (projected liquidity index), RAY. `rateConvention = Cumulative (0)`. Validates `FLASHLOAN_PREMIUM_TO_PROTOCOL` so flash-loan premium routing can't skew the index. |
| `baseSwapRateOracle` (fixed side) | `UpgradableTenorRateOracle` → [`IndexBaseRateV1`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/IndexBaseRateV1.sol) over the supply-index source | Generic trailing-TWAR ring (N=8, bracketing lookup, stale-gap fail-closed); per-tenor **compounded (bumped)** quote on the BUY_FIXED slot. |
| `floatingBaseSwapRateOracle` | `RawIndexBaseRateV1` — raw (un-bumped) quote off the **same ring** | BUY_FLOATING side receives the fixed leg — raw CC quote keeps the fixed leg at or below what the index realizes. |
| `riskPremiumOracle` × 2 | `UpgradableSidedPremiumOracle` (per tenor × side) → `RiskRateOracle` ← Victory Lambda | Same pipeline as the borrow markets; requires a **supply-rate producer variant** of the Lambda (up/lo premiums from supply-rate history + IRM/utilization params). |

## 3. Per-Market Parameters

| | 30d | 60d | 90d |
|---|---|---|---|
| `swapTerm` (sec) | 2,592,000 | 5,184,000 | 7,776,000 |
| `numBuckets` | 8 | 8 | 8 |
| `bucketInterval` (sec) | 432,000 (5d) | 864,000 (10d) | 1,296,000 (15d) |
| `leverageMultiplier` | `1.75e18` (1.75x) | `1.75e18` (1.75x) | `1.5e18` (1.5x) |
| `utilFeeSlopeWad` | `0.01e18` (1%) | `0.01e18` (1%) | `0.01e18` (1%) |
| `kinkUtilization` | `0.85e18` (85%) | `0.85e18` (85%) | `0.85e18` (85%) |
| `maxKinkFeeWad` | `0.20e18` (20%) | `0.20e18` (20%) | `0.20e18` (20%) |
| `earlyExitAllowed` / `earlyExitFee` | `true` / 25% | `true` / 25% | `true` / 25% |
| `liquidationIncentive` | `2e16` (2%) | `2e16` (2%) | `2e16` (2%) |
| `lpWhitelistEnabled` | `false` | `false` | `false` |
| `minCollateral` | `5e6` (5 USDC) | `5e6` (5 USDC) | `5e6` (5 USDC) |
| `rateConvention` | Cumulative (0) | Cumulative (0) | Cumulative (0) |

Identical to the borrow-market proposal except the oracle stack. That is deliberate — see §4.

## 4. Rationale (deltas from the borrow markets)

### 4.1 Leverage — one notch below the borrow markets

The earlier draft assumed supply premiums scale down with the rate level, making `M*` scale-invariant and the ladder equal to borrow's. **The measured deviation data falsified that**: supply's 90% bands (Jan 2023 – Jun 2026) are nearly as wide as borrow's in absolute bp — up-side ratio ~0.83–0.88, down-side ~0.95–0.99 — on a base ~17% lower. Nearly-equal absolute risk on less collateral (collateral scales with the rate) means *lower* supported leverage, not equal.

No supply premium model exists yet, so premiums here are the borrow markets' live Victory quotes scaled by the measured band ratios (base ≈ 3.3% live, fee ≈ 0.20%):

| Tenor | rp up / lo (pp) | Binding M* | Proposed M | Buyer cushion |
|---|---|---|---|---|
| 30d | 1.11 / 0.51 | ~2.2x | **1.75x** | +47bp |
| 60d | 0.96 / 0.62 | ~2.3x | **1.75x** | +57bp |
| 90d | 1.21 / 0.72 | ~2.0x | **1.5x** | +68bp |

The ladder holds the same ~+40bp-plus standard as the borrow markets (binding corner: BUY_FLOATING buyer, regime charge counted in the band). The alternative **2x / 2x / 1.75x** matches borrow's ladder at thinner cushions (+19/+28/+28bp) — defensible if the supply model, once built, quotes tighter than the band-ratio scaling. Pool-side thresholds sit `base/M + fee` beyond the band edges (~2.1–2.4pp) — the supply rate would have to roughly triple, term-averaged, to touch LP backing.

**To calibrate before launch**: build the supply premium model (the AaveAdapter currently prices borrow only) and re-quote this table from it. Supply-rate vol has a driver borrow vol lacks — utilization swings (large supplies/withdrawals move the rate with no borrow-rate change) — which is the likely source of the wider-than-level-scaled bands.

### 4.2 Mint/burn tax posture

Cap-bind thresholds at the live 3.3% float: buyer-side `float × M/(M−1)` = 7.7% / 7.7% / 9.9% by tenor; pool-side `float × M/(M+1)` = 2.1% / 2.1% / 2.0%. The low ladder is a tax bonus: entries only become tax-exposed at 2.3–3× the float. The live float sits in band 2 (2.28–3.46%); realistic entries cluster in bands 2–3 and net exactly → **~0 bps round-trip tax**, per the measured results in [aave_launch_markets.md §4.8](aave_launch_markets.md). Any exposure requires entries at 2.3×+ the float and remains NAV-proportional, self-expiring, and keeper-reclaimable.

### 4.3 Everything else

- **Bucket scheme**: protocol-driven (E729 floors the interval at `term/6`; E705 minimum + 1 slack slot) — identical for every market regardless of underlying. See [aave_launch_markets.md §4.5](aave_launch_markets.md).
- **Fee curve**: Aave supply utilization is as sticky as borrow utilization; 20% maxKinkFee stands.
- **minCollateral / liquidationIncentive**: same coupling analysis; implied min notionals at $5 (live base 3.3%): ~$3,226 / $1,613 / $922 by tenor. Keeper backstop for collateral $5–34 (§6 of the borrow doc).
- **Early exit**: same hedger persona (supply-side users hedging deposit yield), same 25%.

## 5. Pre-Launch Checklist (deltas)

- [ ] Build the supply-rate premium model (deviation bands are measured — Jan 2023 – Jun 2026 — but the state-dependent pricing model exists for borrow only); re-quote §4.1 from it and revisit the 2x/2x/1.75x alternative if it prices tighter than the band-ratio scaling.
- [ ] Build/deploy the Victory Lambda **supply-rate variant**; premiums posted and `isValid=true` before `createMarket`.
- [ ] Deploy `IndexBaseRateV1` over the supply-index source with the raw floating-side quote off the same ring; verify the fixed-side (bumped) quote ≥ floating-side (raw) quote invariant on a fork.
- [ ] Confirm `FLASHLOAN_PREMIUM_TO_PROTOCOL` validation passes against current Aave config.
- [ ] Everything in the borrow doc's §5 that is oracle-agnostic (gas re-measure, `validateMarketParams` fork check, keeper deployed).
