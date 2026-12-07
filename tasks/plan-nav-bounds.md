# Plan: Conservative NAV bounds + accrued-only mint

Branch: `fix/early-exit-nav-vesting`. Final design after eliminating alternatives:
exact per-swap valuation (O(n) gas on mainnet), liquidatability blocking (false positives
/ enumeration griefing). This design has no blocking and no per-swap enumeration anywhere.

Closes:
- **Cap-after-netting** — via the auditor's option 3: bands as approximation + formal
  max-error bound + conservative adjustment, pinned by a containment fuzz test.
- **Liquidation-ordering NAV** — via accrued-only mint + liquidation-threshold-aware
  burn lower bound.

## Design

Share-mutating prices are never exact-or-blocked; they are exact-or-biased-toward-incumbents:

- **Mint** = accrued-only NAV using each bucket's UPPER bound, no vesting deduction.
- **Burn** = min(fair, accrued) as today, but each leg uses each bucket's LOWER bound,
  vesting-deducted.
- **Bands kept** — they bound the rate boxes the bounds are computed from.

### The bound (one-sided overshoot correction, O(1) per bucket)

Netting error comes only from individual clamps that raw aggregation ignores:

- Burn legs (NAV must never be overstated): only a member's gain past its own buyer-
  collateral cap can inflate the netted value. Subtract the worst-case gain overshoot,
  computed at the bucket's box corners:
  `lower = nettedRaw − maxGainOvershootPerNotional × lpNotional`, floored at
  `−totalPoolBacking`. Losses counted raw (clamping only shrinks losses — already
  pessimistic for the exiter).
- Mint (NAV must never be understated): mirror — add worst-case loss overshoot, capped
  at `+totalBuyerCollateral`.
- **Liquidation-threshold awareness** (closes the incentive slice): in the burn lower
  bound, when a member could be past the pool-side liquidation threshold
  (backing − incentive) at a box corner, extend that loss contribution to the FULL
  backing — matching what liquidation actually transfers, not what has accrued.
- Bounds intersect with aggregate collateral totals — always finite, including the
  open-ended outer bands (answers that auditor objection).
- **Self-collapsing**: overshoot terms are zero unless a cap could bind at a corner —
  the price equals today's netted value in all calm states, at zero extra cost.

Properties (state to auditor):
1. Sound: true Σ per-swap-clamped PnL always ∈ [burn basis, mint basis]. No netting
   state or transaction ordering lets a minter or burner extract from incumbents.
2. Always transactable — spread instead of blocking; spread favors remaining LPs.
3. Residuals: stale-wide boxes can hold a spread open after the offending swap exits
   (clears on bucket turnover; penalty accrues to incumbents — availability preserved).

## Work items

### 1. Bucket value boxes — `Types.sol`, `Utils.sol`
- Add to `Types.Bucket` (~2 packed slots):
  `minLpRate`/`maxLpRate` (int128, WAD), `minEntryIndex`/`maxEntryIndex` (uint128, RAY),
  `minUtilFee`/`maxUtilFee`/`minRiskPremium`/`maxRiskPremium` (uint64).
- Entry-time box: derived free from `weightedEntryTime / lpNotional` (average of values
  in one window stays in the window) — no storage.
- `addSwapToBucket`: widen boxes. `removeSwapFromBucket`: stale-wide (sound — only
  widens the spread); reset when bucket empties. Fresh redeploy — no migration.

### 2. Bound math — new library (EIP-170: Utils/SwapCore near cap)
- `bucketPnLLower(...)` / `bucketPnLUpper(...)`: netted value ± corner-evaluated
  overshoot, aggregate-collateral intersection, liquidation-threshold extension.
- Corner evaluation: per-notional PnL and per-notional caps reconstructed from box
  corners using the same formulas `buySwap`/`isSwapLiquidatable` use. Liquidatability
  and caps are notional-independent (both sides scale linearly) — the corner check is a
  pure function of the boxed variables.
- Spec obligation: per-variable monotonicity lemmas (or full corner enumeration where
  unclear — Cumulative index-ratio term needs care). Both marks: accrued (mint + burn
  accrued leg) and fair (burn fair leg — projected rate is market-common, not a box axis).

### 3. Pricing wiring — `VirtualShareLib.sol`, `SwapCore.sol`
- New `poolMintPrice`: accrued-only, upper bounds, no `deductVesting`, idle-pool branch
  preserved. Replaces `poolSharePriceWithMint` in `supplyCollateral`.
- `poolBurnPrice`: both legs via lower bounds; keep min + vesting deduction. Rewrite the
  "known slack" natspec (incentive slice + netting) — superseded by the bounds.
- `getLpValue` / `Views.getLpVestState` / `KairosMarketAdapter._realAssets`: burn basis
  (lower bounds). `getPoolSharePrice` stays fair midpoint, documented non-transactable.
- `CollateralSupplied` event semantics change → audit indexer handlers + frontend.

### Decision points
- Vest anchor basis: recommend burn price at deposit (anchoring to the higher mint price
  would keep the withdraw cap from ever binding).
- E414 floor-guard basis: pick and document.
- Library placement: confirm on size output (user compiles).

### 4. Tests (Foundry; `forge test` locally, Hardhat suite to CI)
- **Containment fuzz (headline auditor deliverable)**: random buckets — heterogeneous
  rates/times/indices/fees/notionals, both rate types, all conventions, no/one/multi-cap
  regimes, both marks: exact Σ per-swap-clamped PnL ∈ [lower, upper] always.
- **Collapse property**: lower == upper == netted whenever no cap can bind at any corner.
- **Finding-1 PoC regression**: auditor's two-swap ±367 scenario — deposit prices at the
  upper bound (≥ true +245 NAV); both orderings converge; no dilution.
- **Finding-2 PoC regression**: mint before buyer liquidation pays ≥ post-liquidation
  value; burn before pool liquidation (47.5 vs 50 threshold case) receives ≤ full-backing
  value. Both orderings equal.
- **Spread characterization**: stale-box spread persists after offender exits, clears on
  bucket turnover; document.
- Expect churn: MtMSharePrice, SharePriceCharacterization, LpVesting, WithdrawBurnFloor,
  EarlyExitVesting, SlippageProtection (minSharesOut), Liquidation, BucketRateBands
  (bands stay; comments reframed as bound inputs).

### 5. Docs & downstream
- Natspec: `NUM_RATE_BANDS` (bands = rate-box inputs to the bounds), `poolBurnPrice`,
  `calculateBucketUnrealizedPnL`; `contracts/CLAUDE.md` invariant: share mutations price
  at conservative bounds that contain the exact per-swap-capped NAV.
- TS caller sweep for changed signatures (deploy/tasks/tests escape forge+tsc).
- Auditor response: option-3 package — bands (approximation) + overshoot bounds (formal
  max-error bound) + mint-high/burn-low (conservative adjustment) + containment fuzz
  (the guarantee); accrued-only mint additionally closes the liquidation-ordering finding.

## Sequencing

1 → 2 (boxes, bound math + spec lemmas) is the critical path; containment fuzz lands WITH
2, not after. 3 (wiring + accrued mint) next. 4 remainder, then 5.
