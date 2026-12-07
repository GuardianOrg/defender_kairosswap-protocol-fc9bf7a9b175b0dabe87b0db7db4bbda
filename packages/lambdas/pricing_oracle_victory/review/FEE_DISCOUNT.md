# The utilization-fee discount — what it cancels, what it reads, what is open

## 1. The job

`SwapCore.buySwap` charges every swap a utilization fee on top of the posted
premium, on both sides, paid by the buyer to that market's LP pool. It is the
average of the market's fee curve over the share of the pool the buy locks,
priced on the seasoned depth so a just-in-time deposit cannot suppress it:

    f(u) = slope · u                                             u ≤ kink
    f(u) = slope · kink + maxKinkFee · ((u − kink)/(1 − kink))²  u > kink
    fee  = (F(u_pre + share) − F(u_pre)) / share

Mainnet Aave markets: slope 0.01, kink 0.85, maxKinkFee 0.20 (0.30 on the
newest set). One bp per 1% of the pool below the kink, 85 bp at it, a cliff
above. A 25% bite of an empty pool pays 12.5 bp; from 50% full, 62.5 bp.

The premium tables cover the rate risk alone. The fee is added after, so the
buyer's all-in is the calibrated width plus the fee, dearer than the quote we
meant to post. With the inventory lean enforced the crowded pool's tilt is
already priced by the lean, so below the kink the fee is a second impact curve
stacked on it, and on a balanced book it is the only thing charging for the
pool being full, which costs volume on a hedged book.

## 2. The discount

Per side, from its own pool (the fixed market's for the up side, the floating
market's for the lo side):

    discount = min(fee(u_pool, shareOfPool), f(kink))

`u_pool` is locked collateral over the seasoned depth capped at spot,
`min(EMA, spot)`, what the contract prices on (`Utils.accrueUtilAvg`). `shareOfPool` is the largest bite one buyer can take, the buy rate limit's
share, so the limit-size buyer pays exactly width ± lean and every smaller buyer
is ahead by at most slope × share / 2 (12.5 bp at 25%). The cap at f(kink) is
where the discount stops growing: past it the fee runs through the cliff and the
buyer pays the excess, which is the capacity guard left with the contract.

Composition, in the order the code runs: widths → center shifts → clamp → gate
charge → **discount** → lean → clamp. The discount comes off the side as a
negative width; the lean is slope × book state and does not read the width, so
it is unchanged; the final clamp at zero is still the one the chain sees. Where
the lean already pins the empty side at zero the discount does nothing there,
and that side's buyer pays its pool's own small fee uncovered.

Computed at post time. A buy between ticks moves the fee by at most slope ×
share (25 bp at 25%) until the next post; the LP is never short on that leg.

## 3. What it reads

Nothing new on chain: the fee curve is three fields of the `markets(bytes32)`
tuple the lean's pair read already decodes, and the seasoned depth and locked
collateral are the same read. An entry without an enabled lean cannot enable
the discount, and the discount runs only where the lean runs: a tenor the lean
skips this tick (pair or books not read, no base rate to size capacity on)
keeps its un-discounted sides, so a discounted side never posts without its
lean.

## 4. Rollout

Shipped in `enforce` on the mainnet Aave USDC and USDT entries, ahead of the
buy rate limit (decided 2026-11-05): the discount comes off each side on every
tick, and the fee, discount, applied amount and clamp are archived per side and
printed in the digest. The limit only caps the bite, so it does not change what
the discount exposes: a buyer taking less than `shareOfPool` is ahead by at most
slope × share / 2 with or without it, and a buyer taking more pays more fee than
the discount gave back. What the limit adds is exactness at the top of the
bite, so once it is on chain `shareOfPool` must equal its share. Enforce is
refused unless the lean is enforced on the same entry.

## 5. Open

- Whether a balanced book should still be charged for fullness below the kink
  (a cap on the discount at some utilization under the kink). Shipped as no:
  a balanced book is hedged and the cliff still protects capacity.
- `shareOfPool` is a schedule value with nothing tying it to the contract's
  limit; once the limit is on chain, read the share off it.
