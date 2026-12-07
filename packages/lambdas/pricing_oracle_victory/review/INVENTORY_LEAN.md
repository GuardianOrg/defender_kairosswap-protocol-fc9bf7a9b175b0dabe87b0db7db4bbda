# The inventory lean — what it moves, what it reads, what is open

> Code: `models/inventory_lean.py` (arithmetic), `data/kairos_book.py` (the open-book
> read), `adapter.read_kairos_lean` + `adapter.apply_inventory_lean` (read and
> composition), config `inventoryLean` (`config._inventory_lean`). Opt-in per
> oracle entry and per tenor; independent of the settlement gate; `mode` defaults
> to `enforce`.

## 1. The job

A tenor is served by two Kairos pools, and each pool's LPs carry the other side of
its swaps. When the fixed market's book is full and the floating market's is empty,
the protocol's LPs as a whole are exposed one way. The lean moves the posted pair so
that the next swap on the crowded side pays more and the next swap on the empty
side, the one that offsets the exposure, pays less. That is the whole job: inventory
control. It is not a forecast, not a loss cap, and the premium it moves is not LP
income.

## 2. The state

Per leaned tenor, at the tick's pinned anchor block:

    notional_years(pool) = Σ over unsettled swaps of notional × remaining term (years)
    net                  = notional_years(fixed) − notional_years(floating)
    capacity(pool)       = seasoned collateral × leverage / baseRate(tenor)
    state                = net / capacity(crowded pool), clamped to [−1, 1]

Capacity is the notional·years the pool's seasoned collateral can back at the
tenor's baseRate: the inverse of `SwapFormulas.calculateLPCollateral`, where a
swap locks notional × rate × term / leverage of LP collateral. Seasoned collateral
is the chain's own `utilAcc` projected to the block, exactly as the utilization fee
sees it (`data/kairos_pool.py`). A positive state means the fixed pool is crowded.

The pair is the entry's own `inventoryLean.kairos_markets` ids, checked on read
against the side and tenor they are configured as. Depth is one batch (`markets`,
`utilAcc`), then the book in three round trips through the same executor:
`getExpiryQueueState` (length, pointer) per market, `getExpiryQueueEntry` for every
index from the pointer, `swapPositions` for every entry, keeping `settled == false`.
Nothing is cached between ticks.

## 3. The slope

The lean is price impact: a fixed number of bp per 1% of the crowded pool sold,
read off the state alone,

    lean = slopeBpPerPct × |state| × 100 bp      (default 10 bp per 1%, at most 50)

so 10% of the pool sold moves the pair 100 bp and a locked book moves it slope ×
100 bp. There is no ceiling beyond the state's own clamp at lock, where the crowded
pool cannot take another swap anyway. The widths, the gate's charge and the center
shifts do not enter: the same book leans the same at any premium level, so the
premium can come down later without changing the impact. The buy rate limit's
share does not enter either — it sets how much sells at one price, the slope sets
how far the price moves per unit sold.

Posted as +lean on the crowded pool's premium side and −lean on the empty pool's,
after every width and the gate. The empty side stops at zero, since the posting
path cannot carry a negative premium, and the clamp is recorded; the crowded side
keeps moving. The spread is unchanged until the empty side reaches zero: the pair
moves, it does not widen. Read as an order book, the baseRate is the mid, the
premium the half-spread, the lean the price impact and the limit the depth at the
best quote.

Why the empty side is not pushed below zero: a bid above the pushed mid is a fill
the LPs lose on even when the mid is right. The crowded side with no ceiling is
what carries the push until the offsetting swap comes.

Before this revision the lean was a share of the empty side's width, 0.5 at a
state of 0.85 and 1.0 at lock, so it could never move the pair more than the other
side's premium and shrank with it; see the research note on the time-unrolled
order book for why that was replaced.

## 4. Composition with the center shifts

The lean sits beside the `window` and `ring` shifts of the utilization engine. The
order is widths → floor → markup → center shifts → clamp (the engine), then the
gate's charge, then the lean, then the clamp again. The lean reads nothing from
the quote it lands on, so neither a center correction nor the gate's charge
changes how much it moves.

## 5. Failure modes

- Pair read fails (depth or book, including an id on the wrong side or tenor) →
  lean 0 for every leaned tenor this tick, `skipped: "book_not_read"` in meta, the
  tick posts the un-leaned quote. The lean is inventory control, not a defence,
  so the safe direction is to post.
- No baseRate for the tenor → `skipped: "no_base_rate"` (capacity needs it).
- A position naming another market than its queue → the read raises (wrong pairing
  would weigh one tenor's swaps on another's quote), which lands in the case above.
- Config: the utilization engine, a non-empty `tenors` list of quoted tenors without
  1d, both ids for every leaned tenor (agreeing with the gate's when the entry has
  one), and a legal slope (0 < slopeBpPerPct ≤ 50). The old ladder keys (`kink`,
  `fractionAtKink`, `fractionAtLock`) are refused. Each gap raises at build.

## 6. Rollout

Enabled per entry and per tenor through the schedule, enforce by default. The
state, slope and lean land under each archived quote's `inventory_lean` and the
tick's `kairos_books`, and the daily digest prints one line per market, so the
sign, pairing and size are checkable against the books from the first tick.
`mode: "observe"` exists for a market where that check should run before the
quote moves; it cannot show the flow response, only the measurement.

## 7. Open, recorded in the research todo

- The collateral gap between a tenor's two pools: the lean cannot create room.
- Netting across tenors: a 90d book with 30 days left offsets a 30d swap for the
  protocol as a whole but not for the 90d pool's LPs. The state engine could be
  extended to remaining-term buckets across tenors if that one-balance-sheet view
  is ever wanted.
