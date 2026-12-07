# Morpho VaultV2 adapter integration — KairosMarketAdapter

Operating guidance for curators and allocators of a Morpho VaultV2 that holds Kairos LP positions
through `contracts/v1.1/adapters/KairosMarketAdapter.sol`. The figures come from
`test-foundry/v1.1/MarketAdapterOccupancyGasBudget.t.sol` (isolated, one adapter per vault) and are
re-measured there in CI; when this page and the gate disagree, the gate is right.

## Valuation cost and how it sums

`realAssets()` is the market's exact netted mark: a walk over every occupied sub-bucket, roughly
linear in occupancy (~7.2M gas cold at the 63-sub-bucket occupancy ceiling). VaultV2's
`accrueInterest` reads every adapter's `realAssets()` once per transaction on `deposit`, `mint`,
`withdraw`, `redeem`, `allocate` and the penalty withdraw inside `forceDeallocate`. The allocator's
`deallocate` is the one path that does not accrue.

The cost therefore sums across a vault's Kairos adapters and is paid by every depositor: two markets
near the ceiling bring the vault's own deposits and withdrawals near the 16,777,216 per-transaction
cap (EIP-7825), three exceed it. Size a vault by the sum of its markets' occupancy ceilings,
`(swapTerm / bucketInterval + 1) × 9` sub-buckets each, and hold one busy Kairos market per vault
until `realAssets()` is O(1).

## Fit points (one adapter, isolated)

| path | cost | fits the cap up to |
|---|---|---|
| allocator `deallocate` | burn fold | 63 sub-buckets on every gated book (worst: single-mark mixed fold at 2x, 13.39M) |
| completing `forceDeallocate` | burn fold + accrual walk | 45 sub-buckets (12.54M); one fill larger E421 refuses first |
| `allocate` | accrual walk + supply fold | 54 sub-buckets (worst ~16.0M); not 63 (16.4–18.3M) |
| `deposit` / `withdraw` / `redeem` | accrual walk per adapter | ~7.2M per ceiling market, summed over adapters |

At the ceiling the forced path on the gate's books is refused by E421 before its accrual, so it
costs the fold alone and reverts with a reason rather than out of gas. A market created with
`bucketInterval ≥ swapTerm / 4` has a 45-sub-bucket ceiling and fits every path with one adapter.
The direct LP path is unaffected by any of this.

## Forced-exit policy

`vault.forceDeallocate` reaches `SwapCore.withdrawCollateralWithValuation(permissionless = true)`,
which refuses on the same valuation that prices the burn:

- **E420** — the position's profit-vest cap binds beyond a 0.01 ppm dust band.
- **E421** — a liquidation gap is open: a buyer-side cap binds anywhere, or the accrued leg's lower
  bound clears the fair leg's upper.
- **E422** — the exit would forfeit more of `assets` to the market's other LPs than the vault's
  `forceDeallocatePenalty` on those same `assets`, floored at 1 ppm. The penalty is the tolerance:
  at zero only rounding passes; at the 2% maximum a netting margin or a draining settlement reserve
  worth up to 2% of the exit passes. The forcer pays the penalty into the vault, but Vault V2
  recognizes it only as interest, at up to the vault's `maxRate`, and shares it with the
  performance-fee recipient and anyone who deposits while it drains. The forfeit lowers
  `realAssets()` at the next accrual. So remaining depositors are repaid over time, a stayer who
  redeems first keeps none of it, and at a `maxRate` of zero (a new vault's default) the forfeit is
  never recovered. Curators who rely on the penalty to protect stayers should run a nonzero
  `maxRate`.

The allocator's `deallocate` is exempt. E421 and E422 self-resolve (liquidation, settlement,
drip, a higher penalty). E420 clears at vest expiry, but allocations can postpone it (see
Allocation cadence). The other exception is a false E421: the cap-bind signal comes from each
bucket's value box, so it can fire while every member is solvent. One cause is a minimum-size,
zero-surplus swap beside larger co-members. Another is two same-band entries in one bucket window
whose reference index grew by more than about `swapRate × swapTerm / leverage` between them: under
flat rates, entries more than `swapTerm / leverage` apart, which only markets with
`bucketInterval > swapTerm / leverage` allow; elsewhere, a large rate move inside one bucket window
(`docs/lp-withdraw-tax-findings.md` Part 14). Either clears only when the members causing it leave
the bucket, up to one swap term, and any buyer can renew it. On a market with
`bucketInterval > swapTerm / leverage` (the 1d/8x markets) it recurs on ordinary flow, keeping
`forceDeallocate` closed for much of the market's life, and exits pay a burn discount.

`forceDeallocate` is therefore not a guaranteed exit; keep the allocator responsive and enough idle
liquidity for expected redemptions. Full-amount and sweep encodings are rejected on the forced
selector.

### Allocation cadence

Each adapter holds one LP position, and SwapCore keeps one profit vest per position. Every
`allocate` extends that vest to `now + lpProfitVestSeconds` (default 12h) for every share and,
mid-vest, never raises its anchor. While the share price is above the anchor and the vest is active,
`forceDeallocate` reverts with E420.

- Allocating more often than once per vest window keeps `forceDeallocate` closed for as long as that
  cadence continues. Over that period Vault V2's in-kind redemption guarantee does not hold.
- A mid-vest allocator `deallocate` burns at the anchor and forfeits the position's in-window gains
  to the market's other LPs.
- To keep `forceDeallocate` available, allocate only after the position's `vestEndTimestamp`
  (`ISwapCore.getLpPosition`) or while it holds no shares. Exit with `fullAmount = true` before
  re-entering: a partial withdrawal leaves residual shares, so the next allocation is still
  mid-vest.

## Allocation mirror

`caps[id].allocation` follows the adapter's `lastReportedAllocation`. An `allocate` reports the
position after the mint and a `deallocate` the position after the burn, each at its own fold's
reported-mark bound (the formal upper endpoint on bracketed buckets, the un-margined netted point
on netted ones): equal to the exact mark within the netting margin on a netted book (tens of ppm),
above it by the bracket width on a bracketed one, never below it. A sweep
(`abi.encode(uint8(1))`, `assets = 0`) reports the exact mark. Every report re-marks the whole
position, so the caps are checked on a live number that never under-states the exposure; on a
bracketed book they can bind early. A sweep does not unblock a top-up the cap refuses: the next
`allocate` sets the allocation to the post-mint bound whatever it held before, so the top-up stays
blocked until the bracket clears or the curator raises the cap. NAV via `realAssets()` is never
stale.

## Deployment ordering

The adapter calls `SwapCore.withdrawCollateralWithValuation` on every deallocate, and destructures
`(sharesMinted, positionValue)` from `supplyCollateral` on every allocate. Neither exists on a
SwapCore implementation predating those entry points, and the second fails in the ABI decoder on
empty returndata — so an adapter built against an older implementation is inert in **both**
directions, not merely unable to exit.

Deploy the factory only after the SwapCore implementation swap has **activated**, not merely been
queued: `SwapStoreGovernor` holds a 3-day timelock, so a factory that ships first leaves every
adapter minted in the gap unusable for days, with a git-tracked deployment record that outlives the
mistake. `deploy/dev/20_deploy_kairos_adapter_factory.ts` refuses to deploy when the live
implementation is missing the entry points; do not bypass it.

Nothing is at risk in the failure itself — it is fail-closed, and no funds can enter a market
through a broken adapter. Existing adapters are unaffected by the upgrade in the other direction:
no SwapCore function was removed, so adapters built against the older implementation keep working
(they retain their own local guards and simply never raise E420–E422).

## Known limits

- A partial withdrawal while the adapter is the market's sole LP can return more or less than
  `assets` and reverts (`UnexpectedWithdrawalAmount`); use `fullAmount = true`.
- A partial exit that leaves a residual worth under one base unit is reported as 1 base unit, not
  zero (the dust anchor), so Morpho's `ZeroAllocation` guard cannot strand the residual. The
  overstatement is one base unit, feeds only the cap checks, and releases with the last share.
- An expired-unsettled swap at the queue head blocks every LP operation (E415) until it is settled;
  locked collateral blocks partials above the unlocked balance (E405).
- `realAssets()` reads the base-rate oracle for the fair leg; a reverting oracle reverts the
  valuation (idle pools price oracle-free). Vault V2 sums every adapter's `realAssets()` with no
  try/catch at the start of `deposit`, `mint`, `withdraw`, `redeem`, `allocate`, `deallocate` and
  `forceDeallocate`, so that revert freezes the whole parent vault, idle cash and unrelated adapters
  included. The buyer adapter fails closed the same way (reference oracle, and the base-rate quote
  on early-exit markets). A lapse in base-ring pokes is enough: on a fork rehearsal the ring was
  still valid 25h after the last poke, invalid by 50h, and took about a day to recover once pokes
  resumed. Alert on missed pokes well inside 48h and keep markets with fragile oracles in their own
  vault. The curator's escape, `removeAdapter`, is timelocked and takes the adapter's value out of
  `totalAssets` until it is re-added.
- `realAssets()` deducts the market's settlement vesting reserve (`ISwapCore.vestingOutstanding`),
  so a vault deposit made while a reserve drains mints against the deducted mark and takes a
  share of the drip from incumbent depositors. The reserve can also exceed the exact windfall
  of the early exit or liquidation that booked it: it is sized on the more conservative of the
  swap's two marginal marks, never less than the windfall. The excess is backed and returns to
  remaining LPs within 30 days. In simulation, a calm-market early exit at ~27% of the pool
  locked understated adapter NAV by 1.5–2.3% for the drip window (0.12% at ~1% locked); a stressed
  liquidation reached ~5.4%. Direct market LPs are unaffected. A curator who wants to close the
  dilution can gate deposits with a `receiveSharesGate` that reads `vestingOutstanding`, at the
  cost of pausing inflows after each booking.
