# Morpho Borrow USDC Launch Markets — Parameter Proposal

> `createMarket` parameters for KairosSwap's first Morpho Blue USDC **borrow-rate** markets: three paired markets (30d / 60d / 90d), USDC swap token, Ethereum mainnet. Companion to [aave_launch_markets.md](aave_launch_markets.md), which holds the full derivations; this doc states values, the Morpho-specific analysis, and the deltas. Liquidation corners follow that doc's §4.1 (premium always charged against the buyer).
>
> **Re-based 2026-10-22** on the current pricing engine (the 2026-10 premium reduction: band cut at the 10th/90th percentile, anchor factor 0, shared composition, 20bp minimum width, strike-error charge) and on live mainnet state. Supersedes the Aug 2026 draft (30/60/90d, 1.75x/1.75x/1.5x, premiums from the retired cc_v3 run).

## 1. Scope

| | |
|---|---|
| **Reference rate** | Morpho Blue borrow index of the **mainnet cbBTC/USDC** market (`0x64d65c9a…fcc64`, AdaptiveCurveIRM), single market |
| **Swap token** | USDC |
| **Markets** | 3 pairs (BUY_FIXED + BUY_FLOATING) at 30d / 60d / 90d → 6 markets. The 60d pair was added 2026-10-28 and analysed at the same block and with the same tables as 30d / 90d. |
| **Live state** (block 26,249,773, 2026-10-22) | Supply $342.5M, borrow $308.6M, **free liquidity $33.9M**, utilization 90.1% (target 90%), rateAtTarget 4.87%, 24h realized 5.02%, market fee 0 |

**Why single-market and not the three-market blend.** The blend (`CumulativeIndexBorrowMorphoBlend`: cbBTC uncapped, WBTC capped 45%, wstETH capped 15%) is the only stack with a mainnet deploy task today. But its contracts sit in `contracts/dev` (outside audit scope), its same-transaction weight-manipulation fix is unmerged, and its Lambda entry has no minimum width, no strike error and only a 30d tenor. The reduced premium table, the minimum width and the strike-error charge were all calibrated for cbBTC/USDC alone.

**How AdaptiveCurve differs from Aave.** The borrow rate is `rateAtTarget × f(err)`, where `err` measures utilization's distance from the 90% target. Unlike Aave's fixed curve, `rateAtTarget` itself drifts at `λ·err` per year (λ = 50). Above target it compounds up, below target it decays, and **it does not spring back when utilization returns to target.** That persistence drives both the premium shape (§4.1) and the manipulation exposure (§4.3).

## 2. Oracle Topology

| Slot | Contract | Notes |
|---|---|---|
| `referenceRateOracle` | [`CumulativeIndexBorrowMorpho`](../packages/hardhat/contracts/oracles/cumulativeIndex/CumulativeIndexBorrowMorpho.sol) | Morpho borrow index projected to the current block, RAY. `rateConvention = Cumulative (0)`. Market-scoped. |
| `baseSwapRateOracle` (fixed) | `UpgradableTenorRateOracle` → [`MorphoBaseRateV1`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/MorphoBaseRateV1.sol) | 24h realized CC rate blended with the block-projected `rateAtTarget` by a tenor weight `w(T)` (0.24 at 30d, 0.08 at 90d), clamped to ¼×–4× of the anchor; compounded quote for the BUY_FIXED slot. |
| `floatingBaseSwapRateOracle` | `UpgradableTenorRateOracle` → [`RawMorphoBaseRateV1`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/RawMorphoBaseRateV1.sol) | Raw view over the same parent ring; `createMarket` enforces the shared-ring pairing (E615). Only the parent is poked. |
| `riskPremiumOracle` × 2 | `UpgradableSidedPremiumOracle` (per tenor × side) → `RiskRateOracle` ← Victory Lambda (`morphoCbbtcUsdcBorrow`) | Up side for BUY_FIXED, lo side for BUY_FLOATING. |

None of this is deployed on mainnet yet (§5).

## 3. Per-Market Parameters

| | 30d | 60d | 90d |
|---|---|---|---|
| `swapTerm` (sec) | 2,592,000 | 5,184,000 | 7,776,000 |
| `bucketInterval` (sec) | 432,000 (5d) | 864,000 (10d) | 1,296,000 (15d) |
| `numBuckets` | 8 | 8 | 8 |
| `leverageMultiplier` | `2e18` (2x) | `2e18` (2x) | `1.75e18` (1.75x) |
| `utilFeeSlopeWad` | `0.01e18` (1%) | `0.01e18` (1%) | `0.01e18` (1%) |
| `kinkUtilization` | `0.85e18` (85%) | `0.85e18` (85%) | `0.85e18` (85%) |
| `maxKinkFeeWad` | **`0.30e18` (30%)** | **`0.30e18` (30%)** | **`0.30e18` (30%)** |
| `earlyExitAllowed` / `earlyExitFee` | `true` / `0.25e18` (25%) | `true` / `0.25e18` (25%) | `true` / `0.25e18` (25%) |
| `capEarlyExitGain` | `false` (not on the live `SwapCore`) | `false` | `false` |
| `buyRateLimitWad` | `0` (not on the live `SwapCore`; 20% per hour after the upgrade) | `0` | `0` |
| `liquidationIncentive` | `2e16` (2%) | `2e16` (2%) | `2e16` (2%) |
| `minCollateral` | `5e6` (5 USDC) | `5e6` (5 USDC) | `5e6` (5 USDC) |
| `lpWhitelistEnabled` | `false` (BUY_FIXED depth managed per §4.3) | `false` | `false` |
| `rateConvention` | Cumulative (0) | Cumulative (0) | Cumulative (0) |

Everything except `maxKinkFeeWad` matches the live mainnet Aave USDC 30d/60d/90d markets, including the leverage ladder.

**The live `SwapCore` predates the buy-rate limit and the early-exit gain cap.** The mainnet implementation is the Aug 2026 one (governor generation 1, nothing queued). Its `createMarket` takes neither argument, so these markets launch without both, like the live Aave markets. Once `SwapCore` is upgraded, the market owner sets the 20% per hour limit with `setBuyRateLimit`; from disabled it applies immediately. The gain cap is written only at creation, so these markets keep early-exit gains uncapped for their whole life.

## 4. Rationale

### 4.1 Premiums the markets will be quoted

The posted premiums come from the shipped table `premium_table_morpho_mainnet_cbbtc_usdc.json` (hash `0d891676`, level 0.90, anchor factor 0, data 2025-01-01 → 2026-08-31). The engine adds a 20bp minimum width and the strike-error charge. Quoted at the live state (§1), the same way the Lambda prices: utilization implied from the base-rate quotes, then `compute_sided_premiums`.

| Tenor | baseRate | up (BUY_FIXED) | lo (BUY_FLOATING) |
|---|---|---|---|
| 30d | 4.80% | **0.80pp** | **0.49pp** |
| 60d | 4.79% | **0.93pp** | **0.58pp** |
| 90d | 4.80% | **1.27pp** | **0.89pp** |

The Aug draft used 1.46/0.74 at 30d and 1.39/1.75 at 90d. The drop comes from the band cut (95% → 80% two-sided) and the state: today's utilization sits at target, not below it, so the anchor-decay side is no longer fat.

**Premiums depend on state.** At a steady state with the live anchor:

| Utilization | 30d up / lo | 60d up / lo | 90d up / lo |
|---|---|---|---|
| 80–90% | 0.76–0.86 / 0.31–0.50 | 0.87–0.96 / 0.43–0.57 | 1.21–1.31 / 0.74–0.88 |
| 92% | 2.38 / 1.14 | 2.73 / 0.91 | 2.86 / 1.11 |
| 95% | 6.67 / 2.17 | 7.75 / 1.43 | 7.74 / 1.46 |

Above target the engine prices the anchor's upward ratchet and the stress floor, so entries during a utilization spike are charged much wider premiums.

**Fresh-data check.** Recalibrating the same table through 2026-10-22 leaves 30d unchanged (0.80 / 0.49), lowers 60d slightly to 0.91 / 0.55 and 90d to 1.12 / 0.74, because Sep–Oct were calm. The shipped table is kept for this proposal; refreshing it is a separate calibration decision.

### 4.2 Leverage — 2x at 30d and 60d, 1.75x at 90d

**What sizes leverage.** The leverage ladder keeps the buyer-side liquidation thresholds outside the 90% band (p05/p95) of realized term-TWAR deviation. Pool-side thresholds then sit far beyond it. The band is a level-0.95 calibration of the same engine on the panel refreshed through 2026-10-22, evaluated at the live state. Buyer collateral assumes `utilFee` 0.20%, as in the Aave doc.

| Tenor | M | 90% band | Buyer-liq ↑ (BUY_FLOATING) | Buyer-liq ↓ (BUY_FIXED) | Pool-liq ↑ / ↓ cushion | Max safe M |
|---|---|---|---|---|---|---|
| 30d | **2x** | 4.08% – 5.88% | 6.85% (**+97bp**) | 2.90% (**+117bp**) | +232 / +237bp | 3.09x |
| 60d | **2x** | 3.65% – 6.27% | 6.80% (**+53bp**) | 2.96% (**+69bp**) | +205 / +204bp | 2.46x |
| 90d | **1.75x** | 3.50% – 6.47% | 7.07% (**+60bp**) | 2.68% (**+82bp**) | +253 / +254bp | 2.13x |

Alternatives considered:

| Tenor | 1.5x | 1.75x | 2x |
|---|---|---|---|
| 30d buyer cushion ↑ / ↓ | +189 / +214bp | +136 / +159bp | +97 / +117bp |
| 60d buyer cushion ↑ / ↓ | +145 / +168bp | +92 / +111bp | +53 / +69bp |
| 90d buyer cushion ↑ / ↓ | +116 / +141bp | +60 / +82bp | +18 / +37bp |

**Why not take the headroom at 30d** (the maximum safe leverage is about 3x):
- The history is short: about 20 independent 30d windows, 10 at 60d and 6 at 90d.
- §4.3's break-even LP depth falls in proportion to leverage.
- The above-target states below thin every cushion.

2x / 2x / 1.75x matches the live Aave ladder and clears the Aave launch standard (+37–46bp) on every buyer corner. 60d at 2x is the thinnest of the three (+53bp); 90d at 2x would leave only +18bp.

**Above-target entries are the residual.** Cushions hold across 80–90% utilization (30d at 2x: +84 to +131bp; 60d at 2x: +51 to +81bp; 90d at 1.75x: +61 to +93bp; the maximum safe leverage stays at 2.9–3.2x, 2.46–2.53x and 2.15–2.18x). Above target the 90% band blows out with the ratchet:

| Utilization | 30d @ 2x buyer ↑ / ↓ | 60d @ 2x buyer ↑ / ↓ | 90d @ 1.75x buyer ↑ / ↓ |
|---|---|---|---|
| 92% | −13 / +6bp (max safe 1.93x) | −53 / −37bp (max safe 1.71x) | −40 / +4bp (max safe 1.58x) |
| 95% | negative at any leverage | negative at any leverage | negative at any leverage |

At 92%, 60d at 2x is the only market with both buyer corners inside the band; 1.75x would hold it to −8 / +20bp.

How rare these states are in the panel:
- **Since 2025-01:** utilization ≥ 92% in 2.4% of hours and ≥ 95% in 0.3%; the longest run ≥ 92% lasted 29 hours.
- **Last 90 days:** ≥ 92% in 0.1% of hours.

Entries in these states pay the wide premiums in §4.1. Once `SwapCore` is upgraded, `buyRateLimitWad` also limits how fast buy-side volume can build during a spike; until then nothing does. We accept that a buyer who enters mid-spike and sees it persist can be liquidated. Pool backing stays out of reach.

**Draft correction.** The Aug draft's 90d row (+55bp) was the BUY_FLOATING corner. Its binding BUY_FIXED corner was +31bp, with a maximum safe leverage of 1.64x against its own 1.5x.

### 4.3 Manipulation exposure and BUY_FIXED pool depth

**The mechanism.** A BUY_FIXED buyer receives the floating leg. An attacker can:
1. Open a BUY_FIXED swap at the honest quote.
2. Borrow USDC on cbBTC/USDC to push utilization slightly above target.
3. Hold until the anchor has ratcheted up.
4. Repay.

The anchor does not spring back, so the rate stays elevated for the rest of the term, while the attacker paid only for the hold. On Aave the rate falls back on repayment, so the same edge requires holding (and paying) for the whole term.

**Measured break-even.** The shipped settlement-gate scan (`worst_settlement_edge`) ran at the live state and the live quotes. Its positive control reproduces GATE.md §4b exactly. Cost is the carry the attacker's own borrow or supply adds (price impact). It is a static lower bound: it assumes no other borrower or supplier reacts.

| Market | Attack | Capital moved | Hold | Edge over premium | Break-even notional | **Break-even LP collateral** (1.5x / 1.75x / 2x) |
|---|---|---|---|---|---|---|
| 30d BUY_FIXED | push to u≈90.7% | ~$2.0M borrowed | 72% of term | 70bp | $3.07M | $8.1k / $6.9k / **$6.1k** |
| 60d BUY_FIXED | push to u≈90.7% | ~$1.9M borrowed | 48% of term | 76bp | $1.82M | $9.5k / $8.2k / **$7.2k** |
| 90d BUY_FIXED | push to u≈90.7% | ~$2.0M borrowed | 43% of term | 111bp | $1.52M | $12.0k / **$10.3k** / $9.0k |
| 30d BUY_FLOATING | crash to u≈80.7% | ~$40M supplied | 63% of term | 48bp | $70.6M | $186k / $159k / **$139k** |
| 60d BUY_FLOATING | crash to u≈82.1% | ~$34M supplied | 50% of term | 59bp | $40.2M | $211k / $181k / **$159k** |
| 90d BUY_FLOATING | crash to u≈80.5% | ~$40M supplied | 42% of term | 78bp | $40.1M | $316k / **$271k** / $237k |

**With Kairos's utilization fee.** The gate's figures assume the attacker can fill the whole pool paying only the premium; the gate leaves the market's own utilization fee out. Filling the pool raises that fee: its marginal rate is `slope × u` up to the 85% kink, then the 30% wall. The attacker stops where the marginal fee equals the edge. These figures are my arithmetic on the gate's output and the contract's fee integral, not a gate run:

| Market (proposed M) | Optimal fill | Edge kept after fee | Break-even LP collateral: gate → with fee |
|---|---|---|---|
| 30d BUY_FIXED (2x) | ~70% of the pool | 35% | $6.1k → **~$17k** |
| 60d BUY_FIXED (2x) | ~76% of the pool | 38% | $7.2k → **~$19k** |
| 90d BUY_FIXED (1.75x) | ~86% of the pool | 53% | $10.3k → **~$20k** |

This assumes an empty pool before the attack; existing buyer utilization raises the fee and the break-even further. The gate's figure stays the conservative bound.

**The exposure is one-sided.**
- **BUY_FLOATING:** crashing the rate needs about $34–40M of supply held for weeks. These pools are safe to $139k–$271k of LP collateral, comparable to Aave's $157k revisit depth.
- **BUY_FIXED:** spiking the rate needs only about $2M borrowed, because the market sits at target with $34M free and the ratchet does the rest. These pools become profitable to attack at **about $6–10k** of LP collateral by the gate's bound, **about $17–20k** with the utilization fee.
- **Leverage barely helps:** 1.25x only raises BUY_FIXED break-even to $10–14k (about $27–28k with the fee).

**Not priced by the gate: forced vault exits (acknowledged).** The gate assumes only a borrow or a supply can move utilization, because a withdrawal first needs a supply. That premise does not hold for supply held in Morpho Vault V2 adapters. `VaultV2.forceDeallocate` has no role check and costs only the vault's `forceDeallocatePenalty`, and the Public Allocator's `reallocateTo` moves supply for no fee. So a caller with no tokens and no vault shares can pull supply it never brought and pin utilization at 100% for gas alone. An audit measured this at block 26,319,421:
- 74% of the market's supply sat in Vault V2 adapters.
- Five vaults holding $24.4M had a zero penalty and no share gate, more than the market's $23.2M of free liquidity. A further $149M sat behind penalties of 1bp or less.
- At 100% utilization the borrow rate is 4× rateAtTarget, and rateAtTarget ratchets up about 14.7% a day without falling back. With the market otherwise static, the BUY_FIXED attack breaks even at a pin of about 26–29 hours on all three tenors. A swap's gain is capped at its backing.
- BUY_FLOATING is not exposed: the only free inflow is about $0.6M.

The market has not held above 97% utilization for more than 3 hours since January 2025, but a refill into a forceable adapter can be pulled back out for gas, so a pin ends only when curators raise penalties, borrowers repay or supply arrives from outside those adapters. Accepted while the BUY_FIXED pools stay small; the depth alert below is the control. **Before listing a new Morpho market,** measure the share of its supply reachable through `forceDeallocate` and the Public Allocator, with each vault's penalty, and size the BUY_FIXED depth alert from it rather than from the borrow carry.

**Illustration** (30d, from the engine's persistence model at the live state). The attacker holds utilization at 90.7%:
- The borrow rate goes from 5.02% to 5.91% immediately.
- It ratchets to 7.31% by day 22, with rateAtTarget going from 4.87% to 6.02%.
- After repayment it settles at 6.21–6.28% for the rest of the term.

The term average the swap settles on is 6.30% against an honest 5.01%. The BUY_FIXED attacker pays 5.60%, leaving the 70bp edge. At 90d the hold is 38 days, the rate peaks at 8.60%, and the term average is 7.20% against 5.26%.

Real reactions (borrowers repaying as the rate rises, utilization falling below target and decaying the anchor) raise the true break-even. The repo has no estimate of how much, and the gate deliberately does not assume one.

**Decision: both pairs permissionless (`lpWhitelistEnabled = false`).** `createMarket` creates BUY_FIXED and BUY_FLOATING together from one parameter set, so the flag is shared by the pair and cannot differ by side; it is written only at creation. Whitelisting would curate both pools and require the market owner to add every LP.

**BUY_FIXED deposits stay open in Earn.** Nothing keeps honest BUY_FIXED depth below break-even, so a pool can pass $6–10k of LP collateral (the gate's bound) in normal use. Past that, a manipulator holding about $2M of cbBTC/USDC borrow profits at the pool's expense. The controls are reactive:

- **Monitoring:** run the settlement gate in `observe` on the Morpho row. Alert when a BUY_FIXED pool's LP collateral approaches about $6k (30d), $7k (60d) or $10k (90d).
- **Escalation:** switch the row's gate to `enforce`. The quote then carries a surcharge up to the full edge (+70bp at 30d, +76bp at 60d, +111bp at 90d), which makes the attack unprofitable at any depth but prices BUY_FIXED out. Enforce has not run in production.
- **After the `SwapCore` upgrade:** setting `buyRateLimitWad` via `setBuyRateLimit` (immediate) becomes the faster brake.
- **Last resort:** the market owner's `terminateMarket` stops new buys on the pair permanently.
- **BUY_FLOATING** needs none of this. Its break-even ($139k–$271k) puts it in the same posture as Aave: gate in `observe`, revisit at about $140k of LP collateral per market.

The older pool-size rule in [morpho-base-rate-manipulation-cost.md](../research/morpho-base-rate-manipulation-cost.md) gives pool collateral < 0.3% of free liquidity, which is about $102k today. That rule predates the ratchet-aware hold scan and is far looser than the measurement above for BUY_FIXED.

### 4.4 Fee curve — 30% `maxKinkFeeWad`

Unchanged from the draft. 20% suits Aave's sticky utilization. AdaptiveCurve's regime moves faster and launch pools will be thin, so the wall above the kink is set at 30%. Below the kink (slope 1%, kink 85%) buyers pay the same fees as on Aave.

### 4.5 Mint/burn tax posture

At a 4.80% float (band 3, 3.46–5.26%):

| Tenor | M | Buyer-side cap-bind threshold `float × M/(M−1)` | Pool-side cap-bind threshold `float × M/(M+1)` |
|---|---|---|---|
| 30d | 2x | 9.60% (band 5 — all of band 4 nets) | 3.20% (inside band 2) |
| 60d | 2x | 9.59% (band 5) | 3.20% (inside band 2) |
| 90d | 1.75x | 11.20% (band 5) | 3.05% (inside band 2) |

Entries in the float's band and the band above it net exactly. Pool-side tax needs entries below about 3.1–3.2%, i.e. swaps opened during a decay episode that are still live when rates recover. As on Aave, the tax is NAV-proportional, expires within one term, and is reclaimable by the daily keeper sweep ([aave_launch_markets.md §4.8](aave_launch_markets.md)). AdaptiveCurve's faster excursions make such entries likelier than on Aave, so the keeper cadence matters more here.

### 4.6 Everything else

- **Buckets:** the interval is `swapTerm / 6` (the E729 floor) and `numBuckets` is 8 (the E705 minimum plus one settlement-lag slot), the same as the live Aave rows. See [aave_launch_markets.md §4.5](aave_launch_markets.md).
- **`minCollateral` / `liquidationIncentive`:** same coupling as Aave. At a 4.80% base, the implied minimum notional at $5 collateral is about **$2.5k (30d), $1.3k (60d) and $0.74k (90d)**.
- **Buyer collateral per $10k notional** (BUY_FIXED / BUY_FLOATING, at live quotes, with `utilFee` 0.20%): 30d **$24 / $23**, 60d **$49 / $46**, 90d **$88 / $82**, plus the upfront protocol fee and the refundable bounty.
- **Early exit:** 25%, without the gain cap (§3). The forfeit-gains rule still keeps a buyer's projected future gains in the pool. The target users are Morpho borrowers hedging isolated-market rate spikes.

## 5. Pre-Launch Checklist

- [x] Add a mainnet cbBTC/USDC **borrow** stack to `deployMorphoBaseRateV1.ts` STACKS.
- [x] Fork rehearsal (2026-10-28, mainnet fork at block 26,291,167): every oracle deploy below ran with its prod command; market-id and IRM cross-checks, E615 pairing, live `validateMarketParams` and both `createMarket` calls passed on the live `SwapCore`. Creation 1.19–1.37M gas per pair, LP deposit 300k, $10k buy 0.83–1.33M. Four buys mined out of gas (`FailedInnerCall()` from the USDC transfer, about 20k short): `RateIndexLib` overwrites the reference oracle's last snapshot within 12s and appends a new slot after, so an estimate taken on the overwrite branch underfunds a tx mined on the append branch. Not Morpho-specific; any market's buy, deposit or exit can hit it when the oracle was updated in the previous block, unless the caller adds gas headroom.
- [x] Deploy `MorphoBaseRateV1` + `RawMorphoBaseRateV1` and the two `UpgradableTenorRateOracle` wrappers (`deployMorphoBaseRateV1 --id morpho_blue_usdc_cbbtc_borrow`), then `set-required-tenors` 30/60/90 on both.
- [x] Deploy `RiskRateOracle` with `--tenor-buckets-days 30,60,90,180,365` (the task's default includes 1d, which the Lambda row does not post) and `--min-rate-bound-wad 0` (the Lambda lifts any premium below the bound up to it; the entry's 20bp minimum width keeps posts above zero). Then deploy the 30d, 60d and 90d `UpgradableSidedPremiumOracle` wrapper pairs. The buckets also cover the 180/365d markets planned next: changing them later is a 3-day timelock whose activation wipes every stored premium, so the live markets would read invalid until the next post.
- [x] Deployed on mainnet 2026-10-29 (blocks 26,299,595–26,299,668): reference index `0xb5D555…5F0a`, `MorphoBaseRateV1` `0x4305Db…9b8c`, wrappers fixed `0x759Bf9…6154` / floating `0x578a8e…2b4D` (required tenors 30/60/90), `RiskRateOracle` `0x9D89E5…63bE` with `--max-age-sec 21600` to match the live Aave oracles, sided wrappers owned by the Safe `0x3Ad863…C45C`.
- **Wait 24h after the reference index deploy before enabling the Lambda row.** The strike-error read looks up the reference index at blocks one TWAR window (24h) back; before the index existed those reads return nothing and every tick fails. The base ring stays valid without pokes until about 48h after its deploy (it records an observation at deploy as well as the seed), so the markets must exist before then for the keeper to take over.
- [x] Lambda row `morphoCbbtcUsdcBorrow` (enabled 2026-10-29, first valid post 2026-10-30; no `settlementGate` yet, see below):
  - Set `baseRateOracle` (the fixed wrapper; the strike-error charge reads its ring) and `riskPremiumContract`. `strikeErrorOracles` is Aave-only and rejected on this row.
  - Keep tenors at 30/60/90/180/365, equal to the oracle's buckets in order.
  - Add a `settlementGate` block (`observe`, or `enforce` under option B). **Not done:** the gate needs a `kairos_markets` id for every tenor the row quotes, and the row quotes 180/365d with no markets; the Lambda also has no `SWAP_CORE_MAINNET`. Wire it before any BUY_FIXED pool nears its depth alert.
  - Enable it.
  - Premiums must be posted and `isValid` before `createMarket`.
- [ ] Re-quote at deploy time (§6 steps 2–4). If utilization sits above target at deploy, re-check §4.2 before creating markets.
- [ ] Keeper: poke the parent base oracle only. On the fork the quote stayed valid through a 25h gap, went invalid by 50h, and came back only 24h after the first recovery poke: a lapse of about two days costs a further day with no buys or early exits. Alert well inside 48h. Include these markets in the daily liquidation and tax sweep.
- [ ] Re-measure the occupancy gas gate with the Morpho reference and base oracles in the read path; the Aave numbers do not carry over.
- [x] BUY_FIXED depth alert (§4.3): keeper `POOL_DEPTH_ALERTS` at $6k / $7k / $10k.
- [ ] Before each new Morpho market listing: measure the supply reachable through `forceDeallocate` and the Public Allocator (with each vault's penalty) and size that market's BUY_FIXED depth alert from it (§4.3, forced vault exits).
- [x] `create-markets` (22-arg `createMarket` on the live `SwapCore`), 2026-10-30, blocks 26,307,631 / 26,307,633 / 26,307,635. Pair ids are recorded above each row in `prodMarkets.config.ts` and listed in `market_whitelist.ts`.
- [ ] After the `SwapCore` upgrade: `setBuyRateLimit` 20% on all six markets.

## 6. Reproducing the numbers

Method used for this revision. Re-run steps 2–4 at deploy time, since the market state will have moved. The 60d figures were added on 2026-10-28 by re-running steps 2–4 at the same block (26,249,773). That rerun reproduced every 30d / 90d figure above, including the band table hash, before the 60d figures were taken.

1. **Panel.** `python -m datakit fetch morpho_mainnet_cbbtc_usdc` then `derive` (from `research/`). This revision's panel runs through block 26,249,100 on 2026-10-22: 18,566 rows, sha256 `94294ab5…`, committed.
2. **Live quotes (§4.1).**
   - Read the cbBTC/USDC market struct, the stored `rateAtTarget` and the 24h borrow-index TWAR at the head block (`data/morpho_reads.py`).
   - Project the anchor to the block (`persistence.anchor_end`).
   - Build per-tenor base rates the `MorphoBaseRateV1` way: `w(T)·TWAR + (1−w(T))·anchor`, clamped to ¼×–4× of the anchor, then the charged-basis bump.
   - Imply utilization from those quotes (`implied_util`).
   - Call `compute_sided_premiums` with the shipped table and a 0.002 minimum width.
   - Positive control: the same path must reproduce `test_morpho_quote.py::test_golden`.
3. **Cushions (§4.2).**
   - Calibrate a band table on the panel with `models/calibrate_morpho.py --level 0.95 --anchor-factor 0 --output <scratch path>`. Always pass `--output`: the default overwrites the shipped table. This revision's hash is `e9a30289`.
   - Evaluate it through `compute_sided_premiums` at the live state with a minimum width of 0. The band edges are `base + up` and `base − lo`.
   - Apply the four corner formulas in [aave_launch_markets.md §4.1](aave_launch_markets.md) with the posted premiums and `utilFee` 0.20%. Bisect each tenor for the largest leverage that keeps both buyer corners outside the band.
4. **Manipulation break-even (§4.3).**
   - Run `worst_settlement_edge` with `MorphoAdapter._rate_model` at the live market totals, with offer = base + up and bid = base_cc − lo from step 2.
   - Break-even LP collateral is `N*·base·T/M`.
   - For the fee-adjusted figure, find the fill `u` where the marginal utilization fee equals the edge, and divide by `u·edge − F(u)` in place of `edge`.
   - Positive control: the same scan at the Aug-12 panel row (block 25,740,600) with a fixed +120bp offer must reproduce GATE.md §4b ($3.92M at 30d, $0.55M at 90d), as `review/verify_scan.py` does.
